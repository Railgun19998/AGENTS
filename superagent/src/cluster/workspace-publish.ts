/** Windows x64 guarded publication. Rename by an open handle, never replace a path
 * unconditionally. A crash can leave the saved original and an absent target.
 * Recovery classifies that gap and will not replay the change or overwrite a third writer. */
import { pin } from './workspace-handles.ts'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, statfsSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Store } from '../app/store.ts'
import { resourceClaims, resourcesFor, type ResourceLease } from './resource-coordinator.ts'
import { suspendDeliveries } from './resource-session.ts'
import { projectFileScope } from './file-handoff.ts'
import { canonical, fileObjectId, isWithin, locateFile } from './file-storage.ts'
import { checkedDirectory, changedWorkspace, type WorkspaceScanCache } from './workspace-files.ts'
import { sameWorkspaceInputs } from './workspace-inputs.ts'
import { sameEntry } from './workspace-merge.ts'
import { nativeObserved } from './native-worktree.ts'
import { assertWorktreeOrigin } from './workspace-worktree.ts'
import { loadWorkspace, recoverWorkspaces, sealWorkspace,
  workspaceDigest, type WorkspaceManifest } from './workspace-store.ts'
import { assertCandidate, assertMissingInputs, currentIntegration, directoryDigest, getIntegration, integrationHead, relocateArtifacts, saveIntegration, staleIntegration,
  proven, type Integration, type PublicationItem } from './workspace-integration.ts'

function sameVersion(a:WorkspaceManifest,b:WorkspaceManifest) { return workspaceDigest(a)===workspaceDigest(b) }
const key=(id:string)=>'workspace-write:'+id
type Hook=(phase:'checked'|'staged'|'before'|'retired'|'installed'|'recorded'|'complete',index:number)=>void
function ordered(c:Integration) {
  const remove=(p:string)=>!c.manifest[p]
  return [...c.paths].sort((a,b)=>remove(a)!==remove(b)?remove(a)?1:-1:(a.length-b.length)*(remove(a)?-1:1) || a.localeCompare(b))
}
function observeOriginal(c:Integration,expected:WorkspaceManifest,scanCache?:WorkspaceScanCache) {
  checkedDirectory(c.root,c.rootId)
  if (!c.nativeGit || !c.gitOrigin || !c.worktreeGrant) throw changedWorkspace()
  assertWorktreeOrigin(c.root,c.gitOrigin)
  assertMissingInputs(c,expected)
  return nativeObserved(c.root,[...Object.keys(expected),...Object.keys(c.manifest),...c.paths],scanCache)
}
function checkOriginal(c:Integration,expected:WorkspaceManifest,scanCache?:WorkspaceScanCache) {
  if (!sameVersion(expected,observeOriginal(c,expected,scanCache))) throw changedWorkspace()
}
/** Stream just a changed file into the guarded journal, without copying
 * alternate streams, ACLs, or materializing an entire large blob in memory. */
function checkContent(root:string,path:string,item:WorkspaceManifest[string],destination?:string) {
  const source=openSync(locateFile(root,path).path,'r')
  try {
    const staged=destination ? openSync(destination,'wx',item.mode) : undefined
    try {
      const hash=createHash('sha256'), block=Buffer.allocUnsafe(128*1024)
      let size=0
      for (let count;(count=readSync(source,block,0,block.length,null));) {
        if ((size+=count)>item.bytes) throw changedWorkspace()
        hash.update(block.subarray(0,count))
        if (staged!==undefined) for (let offset=0;offset<count;) {
          const n=writeSync(staged,block,offset,count-offset)
          if (!n) throw changedWorkspace()
          offset+=n
        }
      }
      if (size!==item.bytes || hash.digest('hex')!==item.sha256) throw changedWorkspace()
      if (staged!==undefined) fsyncSync(staged)
    } finally { if (staged!==undefined) closeSync(staged) }
  } finally { closeSync(source) }
}
function observe(c:Integration,item:PublicationItem,expected:WorkspaceManifest) {
  const next=c.manifest[item.path]
  const path=join(c.root,item.path)
  if (!next) {
    if (lstatSync(path,{throwIfNoEntry:false})) throw changedWorkspace()
    delete expected[item.path]
  } else {
    if (projectFileScope(c.root,item.path)!==canonical(path)) throw changedWorkspace()
    const actual=fileObjectId(path)
    if (!item.object || item.object.split(':').slice(0,2).join(':')!==actual.split(':').slice(0,2).join(':')) throw changedWorkspace()
    if (next.kind==='file') checkContent(c.root,item.path,next)
    item.actual=actual
    expected[item.path]={...next,objectId:actual}
  }
  item.state='written'
}
function finish(store:Store,c:Integration,actual:WorkspaceManifest) {
  if (workspaceDigest(actual,false)!==workspaceDigest(c.manifest,false)) throw changedWorkspace()
  c.mapping=Object.fromEntries(Object.entries(c.manifest).map(([p,v])=>[p,{candidate:v.objectId,actual:actual[p]!.objectId,sha256:v.sha256}]))
  c.directoryDigest=directoryDigest(c)
  checkOriginal(c,actual)
  // Seal workspaces outside a DB transaction. A power loss here keeps the journal protected.
  for (const source of c.sources) {
    const w=loadWorkspace(store,source.id)
    if (w.key!==source.key || w.authorization!==source.authorization || w.owner!==c.owner || w.projectId!==c.projectId ||
        workspaceDigest(w.baseline)!==source.input) throw staleIntegration()
    sealWorkspace(store,source.id,{...source,adoptedBy:c.id})
  }
  for (let cur:Integration|undefined=c;cur && cur.state!=='published';cur=cur.parent?getIntegration(store,cur.parent):undefined) {
    const w=loadWorkspace(store,cur.targetId)
    sealWorkspace(store,w.id,{directoryId:w.directoryId,seal:workspaceDigest(cur.manifest),inventory:cur.manifest})
  }
  if (c.directoryDigest!==directoryDigest(c)) throw changedWorkspace()
  store.atomic(()=>{
    relocateArtifacts(store,c,c.root)
    c.state='published'
    saveIntegration(store,c)
    store.set(key(c.id),{state:'complete',id:c.journal!.id})
  })
  return c
}

/** Release only known, unchanged duplicates after publication. The immutable base remains
 * until the normal workspace collector is allowed to retire it. */
export function retirePublicationStage(store:Store,id:string) {
  const c=getIntegration(store,id), j=c.journal
  if (c.state!=='published' || !j?.stageId || !existsSync(j.stage)) return
  const w=loadWorkspace(store,c.targetId)
  if (w.state!=='delivered' || w.refs.length || j.stage!==join(dirname(w.directory),'publish-'+j.id)) throw changedWorkspace()
  checkedDirectory(dirname(w.directory),w.parentId)
  const guard=pin(j.stage,j.stageId,false,true)
  try {
    for (const [i,item] of j.items.entries()) {
      if (!item.backup || !existsSync(item.backup)) continue
      const old=w.baseline[item.path]
      if (item.state!=='written' || !old || item.backup!==join(j.stage,'old-'+i)) throw changedWorkspace()
      const h=pin(item.backup,old.objectId,true,old.kind==='directory')
      try {
        if (old.kind==='file') checkContent(j.stage,'old-'+i,old)
        else if (readdirSync(item.backup).length) throw changedWorkspace()
        h.remove()
      } finally { h.close() }
    }
  } finally { guard.close() }
  const empty=pin(j.stage,j.stageId,true,true)
  try {
    if (readdirSync(j.stage).length) throw changedWorkspace()
    empty.remove()
  } finally { empty.close() }
  store.set(key(c.id),{id:j.id,state:'complete',collected:true})
}

function requestFor(c:Integration,baseline:WorkspaceManifest) {
  if (!c.nativeGit || !c.worktreeGrant || !c.gitOrigin || c.conversationId) throw staleIntegration()
  return {root:c.root,key:'publish:'+c.id,owner:c.owner,projectId:c.projectId,taskId:c.taskId,
    mode:'host' as const,authorization:c.authorization,reason:'写回已独立验收的集成版本。',resources:[],
    claims:resourceClaims(c.root,c.paths,Object.keys(baseline).filter(k=>baseline[k]!.kind==='file'))}
}

/** Waiting holds no part of the previous execution. A wakeup only permits revalidation. */
export async function publishWhenReady(store:Store,id:string,valid:()=>boolean,signal:AbortSignal) {
  const c=getIntegration(store,id)
  const request=requestFor(c,loadWorkspace(store,c.targetId).baseline)
  const coordinator=resourcesFor(store)
  const check=()=>{
    if (!valid() || signal.aborted || integrationHead(store,c.taskId)?.id!==id ||
        !currentIntegration(store,c) || getIntegration(store,id).state!=='verified') throw staleIntegration()
  }
  check()
  if (coordinator.ready(request,valid)) return publishIntegration(store,id,valid)
  const held=await coordinator.wait(request,signal,check)
  try { check(); return publishIntegration(store,id,valid,undefined,held) }
  finally { coordinator.finish(held) }
}

/** No SQLite transaction spans a file operation, wait, external action or approval. */
export function publishIntegration(store:Store,id:string,valid:()=>boolean,hook?:Hook,reserved?:ResourceLease) {
  const c=getIntegration(store,id)
  if (c.state==='published') return c
  const check=()=>{
    if (!valid() || store.db.isTransaction || integrationHead(store,c.taskId)?.id!==id || !currentIntegration(store,c)) throw staleIntegration()
  }
  check()
  if (c.state!=='verified' || c.journal || !proven(c)) throw staleIntegration()
  const w=assertCandidate(store,c)
  const coordinator=resourcesFor(store)
  const request=requestFor(c,w.baseline)
  const lease=reserved ? coordinator.assert(reserved) : coordinator.acquire(request,valid)
  if (reserved && (lease.mode!=='host' || lease.root!==c.root || lease.owner!==c.owner ||
      lease.projectId!==c.projectId || lease.authorization!==c.authorization ||
      lease.taskId!==c.taskId ||
      request.claims.some(p=>!lease.claims.some(a=>(a.write || !p.write && a.stable) && isWithin(a.path,p.path))))) throw staleIntegration()
  let resume:(()=>void)|undefined
  let retired=false
  const pins:ReturnType<typeof pin>[]=[]
  try {
    const expected=Object.assign(Object.create(null),w.baseline) as WorkspaceManifest
    // Reuse unchanged dependency hashes only between item guards. Each target
    // is re-read under its handle. Final verification does not trust the cache.
    const cache:WorkspaceScanCache=new Map()
    const actual=observeOriginal(c,expected,cache)
    // Git doesn't store an existing directory that holds only unrelated
    // untracked files. Bind that directory's identity and leave it in place.
    const retained=new Set<string>()
    for (const path of c.paths) {
      const entry=actual[path]
      if (expected[path] || entry?.kind!=='directory' || !sameEntry(entry,c.manifest[path])) continue
      expected[path]=entry
      retained.add(path)
    }
    if (!sameVersion(expected,actual)) throw changedWorkspace()
    hook?.('checked',-1)
    const number=randomUUID(), stage=join(dirname(w.directory),'publish-'+number)
    const space=statfsSync(dirname(stage))
    if (space.bavail*space.bsize<c.paths.reduce((n,p)=>n+(c.manifest[p]?.bytes??0),1024*1024) ||
        lstatSync(c.root).dev!==lstatSync(dirname(stage)).dev) throw Error('同卷暂存空间不足或跨卷，保留候选。')
    const items:PublicationItem[]=ordered(c).filter(path=>!retained.has(path)).map((path,i)=>({path,state:'pending',
      prepared:c.manifest[path]?join(stage,'new-'+i):undefined,backup:expected[path]?join(stage,'old-'+i):undefined}))
    c.journal={id:number,lease:lease.id,host:lease.host,stage,items}
    c.state='publishing'
    store.atomic(()=>{
      saveIntegration(store,c)
      store.set(key(id),{state:'pending',id:number,lease:lease.id,claims:lease.claims.filter(a=>a.write)})
    })
    mkdirSync(stage,{mode:0o700})
    c.journal.stageId=checkedDirectory(stage)
    pins.push(pin(stage,c.journal.stageId,false,true),pin(c.root,c.rootId,false,true))
    for (const item of items) {
      if (item.prepared) {
        const entry=c.manifest[item.path]!
        if (entry.kind==='directory') mkdirSync(item.prepared,{mode:entry.mode})
        else checkContent(c.directory,item.path,entry,item.prepared)
        chmodSync(item.prepared,entry.mode)
        item.object=fileObjectId(item.prepared)
      }
      item.state='staged'
    }
    saveIntegration(store,c)
    hook?.('staged',-1)
    check()
    checkOriginal(c,expected,cache)
    assertCandidate(store,c)
    resume=suspendDeliveries(store,lease)
    for (const [i,item] of items.entries()) {
      hook?.('before',i)
      check()
      coordinator.assert(lease)
      const entry=expected[item.path], next=c.manifest[item.path], path=join(c.root,item.path)
      if (projectFileScope(c.root,item.path)!==canonical(path)) throw changedWorkspace()
      const held:ReturnType<typeof pin>[]=[]
      try {
        for (let dir=dirname(item.path).replaceAll('\\','/');dir!=='.';dir=dirname(dir).replaceAll('\\','/'))
          held.push(pin(join(c.root,dir),expected[dir]!.objectId,false,true))
        const old=entry && pin(path,entry.objectId,true,entry.kind==='directory')
        if (old) held.push(old)
        const fresh=item.prepared && pin(item.prepared,item.object!,true,next!.kind==='directory')
        if (fresh) {
          held.push(fresh)
          if ((lstatSync(item.prepared!).mode & 0o777)!==next!.mode) throw changedWorkspace()
          if (next!.kind==='file') checkContent(stage,'new-'+i,next!)
          else if (readdirSync(item.prepared!).length) throw changedWorkspace()
        }
        cache.delete(path)
        checkOriginal(c,expected,cache)
        check()
        if (entry && old) {
          if (entry.kind==='directory' && readdirSync(path).length) throw changedWorkspace()
          old.rename(item.backup!)
          retired=true
          item.state='retired'
          saveIntegration(store,c)
          hook?.('retired',i)
          delete expected[item.path]
          checkOriginal(c,expected,cache)
          assertCandidate(store,c)
        }
        if (fresh) {
          check()
          fresh.rename(path)
          retired=true
        }
        hook?.('installed',i)
        observe(c,item,expected)
        saveIntegration(store,c)
        hook?.('recorded',i)
      } finally { for (const h of held.reverse()) h.close() }
    }
    hook?.('complete',items.length)
    check()
    checkOriginal(c,expected)
    assertCandidate(store,c)
    resume()
    resume=undefined
    return finish(store,c,expected)
  } catch (error) {
    if (c.journal) {
      c.state='review'
      store.atomic(()=>{
        saveIntegration(store,c)
        if (!retired) store.set(key(c.id),{state:'unchanged',id:c.journal!.id})
      })
    }
    throw error
  } finally {
    for (const h of pins.reverse()) h.close()
    try { resume?.() } finally { if (!reserved) coordinator.finish(lease) }
    if (c.journal && getIntegration(store,c.id).state==='published') {
      try { retirePublicationStage(store,c.id) }
      catch { store.set(key(c.id),{state:'complete',id:c.journal?.id,collected:false}) }
    }
  }
}

/** Reopen without a model request, filesystem mutation, synthetic receipt or rollback.
 * Object identity in the staged record is required even if the bytes happen to match. */
export function recoverIntegrations(store:Store) {
  recoverWorkspaces(store)
  for (const name of store.keys('workspace-integration:')) {
    const c=getIntegration(store,name.slice('workspace-integration:'.length))
    if (c.state==='building') { c.state='review'; saveIntegration(store,c); continue }
    if (!c.journal || !['publishing','review'].includes(c.state)) continue
    // Existing review records are evidence. Never reclassify them through another execution mode.
    if (!c.nativeGit && c.state==='review') continue
    const j=c.journal, w=loadWorkspace(store,c.targetId)
    let actual:WorkspaceManifest|undefined
    try {
      checkedDirectory(c.root,c.rootId)
      checkedDirectory(j.stage,j.stageId)
      if (!w.native || c.gitOrigin!==w.worktree?.origin || !sameWorkspaceInputs(c.inputPaths,w.inputPaths)) throw changedWorkspace()
      actual=observeOriginal(c,w.baseline)
    }
    catch { /* keep the entire undecidable scope */ }
    for (const item of j.items) {
      const before=w.baseline[item.path], after=c.manifest[item.path], disk=actual?.[item.path]
      item.state='unknown'
      if (!actual) continue
      if (sameEntry(before,disk) && before?.objectId===disk?.objectId) item.state='unchanged'
      else if (sameEntry(after,disk) && (!before || item.backup && existsSync(item.backup) && fileObjectId(item.backup)===before.objectId) &&
        (!after || disk && item.object && disk.objectId.split(':').slice(0,2).join(':')===item.object.split(':').slice(0,2).join(':') &&
          item.prepared && !existsSync(item.prepared))) {
        item.state='written'
        item.actual=disk?.objectId
      }
    }
    c.state='review'
    store.atomic(()=>{
      saveIntegration(store,c)
      const unknown=new Set(j.items.filter(i=>i.state==='unknown').map(i=>canonical(join(c.root,i.path))))
      store.set(key(c.id),{id:j.id,state:unknown.size?'pending':'classified',lease:j.lease,
        claims:[...unknown].map(path=>({path,write:true}))})
    })
  }
}
