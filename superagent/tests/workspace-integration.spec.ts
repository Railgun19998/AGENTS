import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Store } from '../src/app/store.ts'
import { fileObjectId } from '../src/cluster/file-storage.ts'
import { prepareWorkspace, transitionWorkspace } from '../src/cluster/workspace-store.ts'
import { publicationCurrent, getIntegration, integrateWorkspaces, recordAcceptance, type Integration } from '../src/cluster/workspace-integration.ts'
import { publishIntegration, publishWhenReady, recoverIntegrations } from '../src/cluster/workspace-publish.ts'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'
import { resourceClaims, resourcesFor } from '../src/cluster/resource-coordinator.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'

vi.setConfig({ testTimeout: 180000 })
const cleanups:(()=>Promise<void>)[]=[]
afterEach(async ()=>{ while(cleanups.length) await cleanups.pop()!() })
const ok=()=>true
const read=(root:string,p='x')=>readFileSync(join(root,p),'utf8')
const write=(root:string,v:string,p='x')=>writeFileSync(join(root,p),v)
function fixture() {
  const scratch=resolve('.cache')
  mkdirSync(scratch,{recursive:true})
  const dir=mkdtempSync(join(scratch,'wi-host-')), root=join(dir,'original'),path=join(dir,'db')
  mkdirSync(root)
  const scope={taskId:'group',owner:'test',projectId:'test',grantId:'grant',authorization:'hash',planHash:'plan',root,nativeGit:true as const,worktreeGrant:''}
  let store=new Store(path)
  cleanups.push(async ()=>{ store.close(); await rm(dir,{recursive:true,force:true,maxRetries:8}) })
  function checkout(key:string,writes=['.']) {
    scope.worktreeGrant ||= initializeFixtureGit(store,root,scope.projectId,scope.owner,['.'])
    const w=prepareWorkspace(store,{...scope,key,writes,valid:ok})
    transitionWorkspace(store,w.id,'running')
    return {id:w.id,root:w.directory,actor:key}
  }
  function integrate(...sources:ReturnType<typeof checkout>[]) {
    for (const s of sources) transitionWorkspace(store,s.id,'stopped')
    return integrateWorkspaces(store,scope,sources,ok)
  }
  function verify(c:Integration,passed=true) {
    return recordAcceptance(store,c.id,{digest:c.digest,reviewer:'other',assignment:'verification',
      environment:'win32 fixture',evidence:'checked',paths:c.paths,passed},ok)
  }
  function reopen(id:string) {
    store.close()
    store=new Store(path)
    recoverIntegrations(store)
    return getIntegration(store,id)
  }
  return {get store(){return store},scope,root,integrate,checkout,verify,reopen}
}
it('W01 W02 W04 W11 W12 W16 joins separated edits on current CRLF inputs and writes once',()=>{
  const f=fixture()
  write(f.root,'before\r\nsep1\r\nuser\r\nsep2\r\nafter\r\n')
  write(f.root,'stable','unrelated')
  const untouched=fileObjectId(join(f.root,'unrelated'))
  const a=f.checkout('a',['x']), b=f.checkout('b',['x','docs/page'])
  write(a.root,'A\r\nsep1\r\nuser\r\nsep2\r\nafter\r\n')
  write(b.root,'before\r\nsep1\r\nuser\r\nsep2\r\nB\r\n')
  write(b.root,'notes','docs/page')
  write(f.root,'before\r\nsep1\r\nchat\r\nsep2\r\nafter\r\n')
  const c=f.integrate(a,b)
  expect(c.conflicts).toEqual([])
  expect(read(c.directory)).toBe('A\r\nsep1\r\nchat\r\nsep2\r\nB\r\n')
  expect(read(f.root)).toBe('before\r\nsep1\r\nchat\r\nsep2\r\nafter\r\n')
  expect(()=>publishIntegration(f.store,c.id,ok)).toThrow()
  expect(()=>recordAcceptance(f.store,c.id,{reviewer:'b',assignment:'self',passed:true,digest:c.digest,environment:'dev',evidence:'claim',paths:c.paths},ok)).toThrow()
  f.verify(c)
  const result=publishIntegration(f.store,c.id,ok)
  expect(read(f.root)).toBe('A\r\nsep1\r\nchat\r\nsep2\r\nB\r\n')
  expect(read(f.root,'docs/page')).toBe('notes')
  expect(result.mapping!.x!.actual).not.toBe(result.mapping!.x!.candidate)
  expect(existsSync(result.journal!.stage)).toBe(false)
  expect(fileObjectId(join(f.root,'unrelated'))).toBe(untouched)
  expect(publishIntegration(f.store,c.id,ok).journal!.id).toBe(result.journal!.id)
  expect(f.store.get('schema')).toBe(16)
})
it.each(['overlap','binary','added','delete-edit','rename','unauthorized'] as const)('W13 W14 W15 preserves all inputs for %s',reason=>{
  const f=fixture()
  if (reason!=='added') write(f.root,reason==='binary'?'\0origin':'3')
  const a=f.checkout('a',reason==='unauthorized'?['file']:['.']), b=f.checkout('b')
  if (reason==='rename') {
    renameSync(join(a.root,'x'),join(a.root,'y'))
    renameSync(join(b.root,'x'),join(b.root,'z'))
  } else {
    if (reason==='delete-edit') unlinkSync(join(a.root,'x'))
    else write(a.root,reason==='binary'?'\0left':'5')
    write(b.root,reason==='binary'?'\0right':'10')
  }
  if (reason==='unauthorized') {
    expect(()=>f.integrate(a,b)).toThrow(expect.objectContaining({code:'workspace_scope'}))
    expect(read(a.root)).toBe('5')
  } else {
    const c=f.integrate(a,b)
    expect(c.conflicts.map(v=>v.reason)).toContain(reason)
    expect(()=>f.verify(c)).toThrow()
  }
  expect(existsSync(join(f.root,'x'))).toBe(reason!=='added')
  if (reason!=='added') expect(read(f.root)).toBe(reason==='binary'?'\0origin':'3')
})
it.each(['edit-first','move-first','shared-destination','two-deletions'] as const)('W14 retains both endpoints when the move is ambiguous: %s',kind=>{
  const f=fixture()
  write(f.root,'shared')
  write(f.root,'shared','second')
  const a=f.checkout('first'), b=f.checkout('second')
  renameSync(join(a.root,'x'),join(a.root,'dest'))
  if (kind==='shared-destination') renameSync(join(b.root,'second'),join(b.root,'dest'))
  else if (kind==='two-deletions') unlinkSync(join(a.root,'second'))
  else write(b.root,'edit')
  const c=kind==='edit-first'?f.integrate(b,a):f.integrate(a,b)
  expect(c.state).toBe('conflict')
  expect(()=>f.verify(c)).toThrow()
  expect(read(f.root)).toBe('shared')
  expect(read(f.root,'second')).toBe('shared')
  expect(existsSync(join(f.root,'dest'))).toBe(false)
  expect(read(a.root,'dest')).toBe('shared')
  if (kind==='shared-destination') expect(read(b.root,'dest')).toBe('shared')
})

it('W14 deletes an approved subtree, moves a file and deduplicates equal creations',()=>{
  const f=fixture()
  write(f.root,'original')
  mkdirSync(join(f.root,'old'));write(f.root,'retire','old/out')
  const a=f.checkout('a'), b=f.checkout('b')
  for (const w of [a,b]) write(w.root,'same','equal')
  renameSync(join(a.root,'x'),join(a.root,'moved'))
  rmSync(join(a.root,'old'),{recursive:true})
  const c=f.verify(f.integrate(a,b))
  expect(c.moves).toMatchObject({x:'moved'})
  publishIntegration(f.store,c.id,ok)
  expect(existsSync(join(f.root,'old'))).toBe(false)
  expect(read(f.root,'moved')).toBe('original')
  expect(read(f.root,'equal')).toBe('same')
})
it.each(['early','checked','staged','before','dependency','create','revoke','parent'] as const)('W08 W17 W20 W22 rejects stale publication at %s',phase=>{
  const f=fixture()
  if(phase!=='create')write(f.root,'old')
  write(f.root,'dep','lib')
  mkdirSync(join(f.root,'src'))
  write(f.root,'bound','src/stable')
  const a=f.checkout('a')
  write(a.root,'new')
  const c=f.verify(f.integrate(a))
  const mutate=()=>{renameSync(join(f.root,'x'),join(f.root,'hold'));write(f.root,'old');unlinkSync(join(f.root,'hold'))}
  if (phase==='early') mutate()
  let grant=true
  expect(()=>publishIntegration(f.store,c.id,()=>grant,stage=>{
    if(stage===phase)mutate()
    if(stage==='before'){
      if(phase==='dependency')write(f.root,'other','lib')
      if(phase==='create')write(f.root,'won')
      if(phase==='revoke')grant=false
      if(phase==='parent'){renameSync(join(f.root,'src'),join(f.root,'hold'));mkdirSync(join(f.root,'src'));rmSync(join(f.root,'hold'),{recursive:true})}
    }
  })).toThrow()
  expect(read(f.root)).toBe(phase==='create'?'won':'old')
})
it.each(['continue','changed','cancel','revoke'])('W21 waiting publish rechecks after %s',async cause=>{
  const f=fixture()
  write(f.root,'original')
  const a=f.checkout('a')
  write(a.root,'candidate')
  const c=f.verify(f.integrate(a)), r=resourcesFor(f.store), root=projectFileScope(f.root,'.')
  const request={key:'first',mode:'host' as const,owner:'first',root,authorization:'grant',
    claims:resourceClaims(root,['x']),resources:[],reason:'controlled writer'}
  const lease=r.acquire(request), abort=new AbortController()
  let valid=true
  const pending=publishWhenReady(f.store,c.id,()=>valid,abort.signal)
  expect(read(f.root)).toBe('original')
  expect(r.finish(r.acquire({...request,key:'sibling',claims:resourceClaims(root,['other'])}))).toBe(true)
  if (cause==='changed') write(f.root,'later')
  if (cause==='cancel') abort.abort()
  if (cause==='revoke') valid=false
  r.finish(lease)
  if(cause==='continue') await expect(pending).resolves.toMatchObject({state:'published'})
  else await expect(pending).rejects.toThrow()
  expect(read(f.root)).toBe(cause==='changed'?'later':cause==='continue'?'candidate':'original')
  expect(r.finish(r.acquire(request))).toBe(true)
})

it('W08 W17 handle-based publication protects a target beyond MAX_PATH',()=>{
  const f=fixture(), name='deep'.repeat(36), child='path'.repeat(28)
  mkdirSync(join(f.root,name,child),{recursive:true})
  const path=name+'/'+child+'/result.txt'
  expect(join(f.root,path).length).toBeGreaterThan(260)
  write(f.root,'original',path)
  const a=f.checkout('deep')
  write(a.root,'reviewed',path)
  const c=publishIntegration(f.store,f.verify(f.integrate(a)).id,ok)
  expect(publicationCurrent(f.store,c)).toBe(true)
  expect(read(f.root,path)).toBe('reviewed')
})

it('W20 post-publication dependency replacement invalidates even identical bytes',()=>{
  const f=fixture()
  write(f.root,'dependency','imports')
  const a=f.checkout('a')
  write(a.root,'reviewed')
  const c=publishIntegration(f.store,f.verify(f.integrate(a)).id,ok)
  expect(publicationCurrent(f.store,c)).toBe(true)
  renameSync(join(f.root,'imports'),join(f.root,'old'))
  write(f.root,'dependency','imports')
  expect(publicationCurrent(f.store,c)).toBe(false)
  expect(read(f.root)).toBe('reviewed')
})

it('W21 mutually exclusive publication permits an independent sibling writer',()=>{
  const f=fixture(), a=f.checkout('a')
  write(a.root,'written')
  const c=f.verify(f.integrate(a)), r=resourcesFor(f.store), root=projectFileScope(f.root,'.')
  const claim=(key:string)=>({key,root,mode:'host' as const,owner:'chat',authorization:'grant',claims:resourceClaims(root,[key]),resources:[],reason:'test'})
  publishIntegration(f.store,c.id,ok,stage=>{
    if(stage!=='checked')return
    expect(()=>r.acquire(claim('x'))).toThrow()
    expect(r.finish(r.acquire(claim('other')))).toBe(true)
  })
  expect(read(f.root)).toBe('written')
})
it.each([true,false])('W21 two verified tasks must recompare the same project after the first publisher, intersect=%s',async intersect=>{
  const f=fixture(), second=intersect?'x':'y'
  write(f.root,'base-x')
  write(f.root,'base-y','y')
  const left=f.checkout('left',['x']), right=f.checkout('right',[second])
  write(left.root,'first')
  write(right.root,'second',second)
  const c1=f.verify(f.integrate(left)), scope={...f.scope,root:c1.root,taskId:'independent-task'}
  transitionWorkspace(f.store,right.id,'stopped')
  const c2=f.verify(integrateWorkspaces(f.store,scope,[right],ok))
  const r=resourcesFor(f.store)
  let waiting:Promise<Integration>|undefined
  publishIntegration(f.store,c1.id,ok,phase=>{
    if(phase!=='checked')return
    waiting=publishWhenReady(f.store,c2.id,ok,new AbortController().signal)
    expect(getIntegration(f.store,c2.id).journal).toBeUndefined()
    expect(read(f.root)).toBe('base-x')
    const free=r.acquire({root:c1.root,owner:'observer',mode:'host',key:'other',authorization:'other',
      claims:resourceClaims(c1.root,['unrelated']),resources:[],reason:'unrelated'})
    expect(r.finish(free)).toBe(true)
  })
  // The independent reviewer could read either file. Even a disjoint output
  // cannot reuse this exact proof once a file in its input set has changed.
  await expect(waiting).rejects.toThrow()
  expect(getIntegration(f.store,c2.id).journal).toBeUndefined()
  expect(read(f.root)).toBe('first')
  expect(read(f.root,'y')).toBe('base-y')
  const newVersion=integrateWorkspaces(f.store,scope,[right],ok)
  expect(newVersion.digest).not.toBe(c2.digest)
  expect(newVersion.proofs).toEqual([])
  if(intersect) expect(newVersion.state).toBe('conflict')
  else {
    expect(newVersion.state).toBe('frozen')
    expect(read(newVersion.directory)).toBe('first')
    expect(read(newVersion.directory,'y')).toBe('second')
    publishIntegration(f.store,f.verify(newVersion).id,ok)
    expect(read(f.root,'y')).toBe('second')
  }
  expect(read(f.root)).toBe('first')
  expect(r.view('test').filter(item=>item.state!=='released')).toEqual([])
})
it.each(['building','applied','frozen'] as const)('W29 two reopens after %s cannot manufacture acceptance',phase=>{
  const f=fixture(), a=f.checkout('a')
  write(a.root,'draft')
  transitionWorkspace(f.store,a.id,'stopped')
  expect(()=>integrateWorkspaces(f.store,f.scope,[a],ok,p=>{if(p===phase)throw Error('cut')})).toThrow('cut')
  const id=f.store.keys('workspace-integration:')[0]!.split(':')[1]!
  for (let i=0;i<2;i++){
    const c=f.reopen(id)
    expect(c.state).toBe(phase==='frozen'?'frozen':'review')
    expect(c.proofs).toHaveLength(0)
    expect(read(a.root)).toBe('draft')
    expect(existsSync(join(f.root,'x'))).toBe(false)
  }
})
it.each(['staged','retired','installed','recorded','complete','third'] as const)('W30 interruption at %s preserves written, unwritten or third-party state across two opens',phase=>{
  const f=fixture()
  write(f.root,'old')
  const a=f.checkout('a');write(a.root,'first');write(a.root,'second','y')
  const c=f.verify(f.integrate(a))
  expect(()=>publishIntegration(f.store,c.id,ok,(stage,i)=>{
    if((stage===phase || phase==='third' && stage==='installed') && (i<=0 || stage==='complete'))throw Error('cut')
  })).toThrow('cut')
  if(phase==='third')write(f.root,'user')
  for(let i=0;i<2;i++){
    const result=f.reopen(c.id)
    expect(result.state).toBe('review')
    expect(result.journal!.items.map(v=>v.state)).toEqual([phase==='staged'?'unchanged':phase==='third'||phase==='retired'?'unknown':'written',phase==='complete'?'written':'unchanged'])
    if(phase==='third')expect(read(f.root)).toBe('user')
    expect(()=>publishIntegration(f.store,c.id,ok)).toThrow()
    expect(f.store.db.prepare('select count(*) as n from effect').get()?.n).toBe(0)
  }
})
it('W12 preserves BOM, final newline and two disjoint hunks in one source',()=>{
  const f=fixture()
  write(f.root,'\ufeff1\n2\n3\n4\n5')
  const a=f.checkout('a'), b=f.checkout('b')
  write(a.root,'\ufeffA\n2\n3\n4\nB')
  write(b.root,'\ufeff1\n2\nC\n4\n5')
  const c=f.integrate(a,b)
  expect(c.conflicts).toEqual([])
  expect(read(c.directory)).toBe('\ufeffA\n2\nC\n4\nB')
})
