/** Immutable candidate generations. Content stays in the protected Store area, never in KV. */
import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Store } from '../app/store.ts'
import type { ResourceLease } from './resource-coordinator.ts'
import type { Repositories } from '../core/ports.ts'
import { canonical, fileIdentity, fileObjectId, fileRootId, fingerprint, locateFile } from './file-storage.ts'
import { ClusterError, privateWorkspaceAccess, type ExecutionEnvelope, type TaskGroup } from './model.ts'
import { bytesHash, changesBetween, checkMergeEndpoints, conflictReason, type Conflict } from './workspace-merge.ts'
import { executionPolicy } from './workspace-git.ts'
import { withScaffold, assertWorktreeGrant, loadWorkspace, prepareWorkspace, reviewDirectory, transitionWorkspace, workspaceDigest, workspaceManifest,
  type Workspace, type WorkspaceManifest } from './workspace-store.ts'
import { checkedDirectory } from './workspace-files.ts'
import { sameWorkspaceInputs } from './workspace-inputs.ts'
import { nativeBase, nativeMerge, nativeSnapshot, nativeUntracked } from './native-worktree.ts'
import { assertWorktreeOrigin } from './workspace-worktree.ts'
import { isVerificationReportPath } from './verification-directory.ts'
import { workspaceObservations } from './delivery-model.ts'

export interface IntegrationScope {
  nativeGit?: true
  inputPaths?: string[]
  conversationId?: string
  worktreeGrant?: string | false
  taskId:string; projectId:string; owner:string; root:string; grantId:string; planHash:string; authorization:string
}
export interface AcceptanceProof {
  kind?: 'chat-host-review'
  /** IDs from the audited delivery records. A later review never edits a failed proof. */
  failures?:string[]
  resolves?:string[]
  incomplete?:true
  digest:string; reviewer:string; assignment:string; environment:string; evidence:string; paths:string[]; passed:boolean
}
export interface PublicationItem {
  path:string; prepared?:string; backup?:string; object?:string; actual?:string
  state:'pending'|'staged'|'retired'|'written'|'unchanged'|'unknown'
}
export interface Integration extends IntegrationScope {
  id:string; createdAt:number; parent?:string; targetId:string; directory:string; rootId:string
  gitOrigin?:string
  state:'building'|'conflict'|'frozen'|'failed'|'verified'|'publishing'|'review'|'published'|'superseded'
  sources:{id:string; actor:string; key:string; authorization:string; directoryId:string; seal:string; input:string; output:string; paths:string[]}[]
  conflicts:Conflict[]; moves:Record<string,string>; paths:string[]; digest:string
  manifest:WorkspaceManifest; proofs:AcceptanceProof[]
  directoryDigest?:string
  journal?:{id:string; lease:string; host:string; stage:string; stageId?:string; items:PublicationItem[]}
  mapping?:Record<string,{candidate:string; actual:string; sha256:string}>
}
const prefix='workspace-integration:'
const pointer=(id:string)=>'workspace-head:'+id
export const staleIntegration=()=>new ClusterError(409,'workspace_changed','候选、输入、授权或执行范围已变化，保留现场并停止写回。')
export const hashInputs=(value:unknown)=>bytesHash(Buffer.from(JSON.stringify(value)))
export function getIntegration(store:Store,id:string) {
  const c=store.get<Integration>(prefix+id)
  if (!c || c.id!==id) throw staleIntegration()
  c.manifest=Object.assign(Object.create(null),c.manifest)
  return c
}
export function saveIntegration(store:Store,c:Integration) {
  store.set(prefix+c.id,c)
  return c
}
export function integrationHead(repo:Repositories,taskId:string) {
  const store=repo as Store
  const id=store.get?.<string>(pointer(taskId))
  return id ? getIntegration(store,id) : undefined
}
// A successful merge advances the head, but cannot acknowledge another ticket's
// unresolved proposal. Keep the immutable conflict generations under their grant.
const conflictKey=(taskId:string,grantId:string)=>'workspace-conflicts:'+taskId+':'+grantId
export function pendingConflicts(store:Store,taskId:string,grantId:string) {
  return store.get<string[]>(conflictKey(taskId,grantId)) ?? []
}
export function currentIntegration(store:Store,c:Integration) {
  return store.get('workspace-latest:'+c.taskId)===c.id && !pendingConflicts(store,c.taskId,c.grantId).length
}
function updateConflicts(store:Store,c:Integration) {
  const pending=pendingConflicts(store,c.taskId,c.grantId)
  if (!pending.length && !c.conflicts.length) return
  const latest=c.sources.at(-1)!
  const task=store.cluster.groups.get(c.taskId)
  const ticket=task?.ticket_ids.map(id=>store.tickets.get(id)).find(t=>t?.assignments.at(-1)?.id===latest.key)
  const replaced=new Set(ticket?.assignments.slice(0,-1).map(a=>a.id))
  const remaining=pending.filter(id=>{
    const old=getIntegration(store,id)
    assertScope(c,old)
    const source=old.sources.at(-1)!
    return source.id!==latest.id && !replaced.has(source.key)
  })
  if (c.conflicts.length) remaining.push(c.id)
  store.set(conflictKey(c.taskId,c.grantId),remaining)
}
export function approvedIntegration(group:TaskGroup,envelope:ExecutionEnvelope):IntegrationScope {
  if (!group.project_id || !group.grant_id || !privateWorkspaceAccess(envelope)) throw staleIntegration()
  return {taskId:group.id,owner:group.owner,projectId:group.project_id,grantId:group.grant_id,planHash:envelope.plan_hash,
    authorization:envelope.hash,root:canonical(envelope.working_directory),
    ...(envelope.workspace_inputs && {inputPaths:envelope.workspace_inputs}),
    nativeGit:true,worktreeGrant:envelope.workspace_policy}
}
export function assertScope(scope:IntegrationScope,c:Integration) {
  if (scope.nativeGit!==c.nativeGit || scope.worktreeGrant!==c.worktreeGrant || !sameWorkspaceInputs(scope.inputPaths,c.inputPaths)) throw staleIntegration()
  for (const k of ['taskId','conversationId','owner','projectId','grantId','planHash','authorization','root'] as const)
    if (scope[k]!==c[k]) throw staleIntegration()
}
export function assertCandidate(store:Store,c:Integration) {
  // Older frozen deletions have no corresponding file left to scan.
  if (c.conversationId || c.paths.some(isVerificationReportPath)) throw staleIntegration()
  const w=loadWorkspace(store,c.targetId)
  if (c.directory!==w.directory || c.rootId!==w.rootId || c.root!==w.root || c.authorization!==w.authorization ||
    !c.nativeGit || !c.gitOrigin || !c.worktreeGrant || c.worktreeGrant!==w.anchor?.authorization || c.gitOrigin!==w.worktree?.origin || !sameWorkspaceInputs(w.inputPaths,c.inputPaths) ||
    c.owner!==w.owner || c.projectId!==w.projectId || !['frozen','delivering'].includes(w.state)) throw staleIntegration()
  assertWorktreeGrant(store,w)
  checkedDirectory(c.root,c.rootId)
  // Once publishing, every call is paired with checkOriginal's Git survey.
  if (c.state!=='publishing') assertWorktreeOrigin(c.root,c.gitOrigin)
  checkedDirectory(c.directory,w.directoryId)
  if (workspaceDigest(workspaceManifest(c.directory,true,w))!==workspaceDigest(c.manifest) ||
      c.digest!==candidateDigest(c,w)) throw staleIntegration()
  return w
}
function candidateDigest(c:Integration,w:Workspace) {
  return hashInputs([c.id,c.rootId,c.projectId,c.owner,c.taskId,c.conversationId,c.planHash,c.grantId,c.authorization,c.sources,
    workspaceDigest(w.baseline),workspaceDigest(c.manifest),c.paths,c.conflicts,...c.gitOrigin?[c.gitOrigin]:[],
    ...c.inputPaths?[c.inputPaths]:[],...c.nativeGit?[w.native]:[]])
}
function stopped(w:Workspace,snapshot?:WorkspaceManifest) {
  checkedDirectory(dirname(w.directory),w.parentId)
  checkedDirectory(w.directory,w.directoryId)
  // Empty scaffolding is not an edit, but it is part of the physical tree to guard during collection.
  const inventory=snapshot ? withScaffold(w,snapshot) : workspaceManifest(w.directory,true,w)
  const a=Object.assign(Object.create(null),inventory) as WorkspaceManifest
  for (const [key,id] of Object.entries(w.scaffold).reverse()) {
    if (a[key]?.objectId!==id) throw staleIntegration()
    if (!Object.keys(a).some(k=>k.startsWith(key+'/'))) delete a[key]
  }
  return {a,inventory,seal:workspaceDigest(inventory)}
}

/** The ordered sources are host records, never paths or identities supplied by an agent. */
export function integrateWorkspaces(store:Store,scope:IntegrationScope,ordered:{id:string;actor:string}[],
  valid:()=>boolean, checkpoint?:(phase:'building'|'applied'|'frozen')=>void, reserved?:ResourceLease) {
  if (!ordered.length || new Set(ordered.map(s=>s.id)).size!==ordered.length) throw staleIntegration()
  return assemble(store,scope,ordered,valid,checkpoint,reserved)
}

/** Re-snapshot the published originals under the new grant. There are no edits
 * to apply, no earlier proofs to import and no dependency on old private trees. */
export function inheritPublication(store:Store,group:TaskGroup,e:ExecutionEnvelope,id:string,valid:()=>boolean) {
  const scope=approvedIntegration(group,e)
  const plan=store.cluster.plans.get(group.plan_id!)
  if (!plan || plan.hash!==scope.planHash || plan.inherited_publication?.id!==id ||
      group.envelope_id!==e.id || pendingConflicts(store,scope.taskId,scope.grantId).length) throw staleIntegration()
  return assemble(store,scope,[],valid,undefined,undefined,id)
}

function prepareMerge(store:Store,scope:IntegrationScope,ordered:{id:string;actor:string}[],previous:Integration|undefined,valid:()=>boolean) {
  const base=nativeBase(scope.root,scope.inputPaths)
  const snapshots=new Map<string,ReturnType<typeof stopped>>()
  const moves:Record<string,string>=Object.create(null), touched=new Set<string>()
  let commit=base.commit, conflict:{source:string;paths:string[];reason?:Conflict['reason']}|undefined
  for (const {id,actor} of ordered) {
    const w=loadWorkspace(store,id)
    if (!valid() || !actor || !w.native || !w.worktree || w.worktree.origin!==base.origin ||
        w.owner!==scope.owner || w.projectId!==scope.projectId || w.authorization!==scope.authorization ||
        !sameWorkspaceInputs(w.inputPaths,scope.inputPaths) || !['stopped','frozen','conflict'].includes(w.state) ||
        (w.source ? !previous || !ancestorTarget(store,previous,w.source) :
          w.root!==canonical(scope.root) || w.rootId!==checkedDirectory(scope.root))) throw staleIntegration()
    assertWorktreeGrant(store,w)
    const snapshot=nativeSnapshot(w.worktree,w.writes)
    snapshots.set(id,stopped(w,snapshot.manifest))
    if (snapshot.commit===w.native.commit) continue
    const rejected=checkMergeEndpoints(w,base.manifest,snapshot.manifest,snapshot.changes,moves,touched)
    if (rejected) { conflict={source:id,...rejected}; break }
    if (commit===w.native.commit) { commit=snapshot.commit; continue }
    const result=nativeMerge(scope.root,w.native.commit,commit,snapshot.commit)
    if (!result.commit) { conflict={source:id,paths:result.conflicts}; break }
    commit=result.commit
  }
  return {base,commit,snapshots,conflict,moves}
}

function assemble(store:Store,scope:IntegrationScope,ordered:{id:string;actor:string}[],
  valid:()=>boolean, checkpoint?:(phase:'building'|'applied'|'frozen')=>void, reserved?:ResourceLease, inherited?:string) {
  const policy=executionPolicy(store,scope.projectId)
  if (!valid() || scope.conversationId || !scope.nativeGit || !scope.worktreeGrant || scope.worktreeGrant!==policy?.authorization ||
      policy.owner!==scope.owner || policy.rootId!==checkedDirectory(scope.root)) throw staleIntegration()
  const expectedHead=integrationHead(store,scope.taskId)
  // A revision never imports files or proofs under a superseded grant.
  if (expectedHead && (expectedHead.owner!==scope.owner || expectedHead.projectId!==scope.projectId ||
      expectedHead.journal && expectedHead.state!=='published')) throw staleIntegration()
  const previous=expectedHead?.grantId===scope.grantId ? expectedHead : undefined
  if (inherited && (!expectedHead || previous || expectedHead.id!==inherited || expectedHead.root!==scope.root ||
      expectedHead.taskId!==scope.taskId || !sameWorkspaceInputs(scope.inputPaths,expectedHead.inputPaths) ||
      !publicationCurrent(store,expectedHead))) throw staleIntegration()
  if (previous && previous.state!=='published') {
    assertScope(scope,previous)
    if (previous.journal) throw staleIntegration()
  }
  // Fail before reserving an integration tree if the project switched
  // branches after dispatch. A later switch is caught again before freezing.
  if (ordered.length) {
    const first=loadWorkspace(store,ordered[0]!.id)
    if (!first.worktree?.origin || first.worktree.root!==canonical(scope.root) ||
        first.authorization!==scope.authorization || first.projectId!==scope.projectId || first.owner!==scope.owner) throw staleIntegration()
    assertWorktreeOrigin(scope.root,first.worktree.origin)
  }
  // Git constructs the merged tree before checkout. The frozen target is a
  // checkout of this commit, never a filesystem overlay on another checkout.
  const merged = prepareMerge(store,scope,ordered,previous,valid)
  const id=randomUUID()
  const target=prepareWorkspace(store,{...scope,
    key:'integrate:'+id,writes:[],valid,nativeTarget:merged},reserved)
  const c:Integration={...scope,root:target.root,rootId:target.rootId,id,createdAt:Date.now(),parent:previous?.id,
    ...(target.worktree && {gitOrigin:target.worktree.origin}),
    targetId:target.id,directory:target.directory,state:'building',sources:[],conflicts:[],moves:merged.moves,
    manifest:Object.create(null),paths:[],digest:'',proofs:[]}
  // For a read-only inheritance the previous publication must stay current
  // until its replacement and artifact locations can be committed together.
  if (!inherited) {
    saveIntegration(store,c)
    store.set('workspace-latest:'+c.taskId,c.id)
  }
  checkpoint?.('building')
  transitionWorkspace(store,target.id,'stopped')
  transitionWorkspace(store,target.id,'integrating')
  const touched=new Set<string>()
  // Keep only changed endpoints and their ancestors, not another full copy of each tree.
  const endpoints: NonNullable<Conflict['endpoints']> = []
  for (const {id:sourceId,actor} of ordered) {
    const w=loadWorkspace(store,sourceId)
    if (!actor || w.owner!==scope.owner || w.projectId!==scope.projectId || w.authorization!==scope.authorization ||
      !sameWorkspaceInputs(w.inputPaths,scope.inputPaths) ||
      w.worktree?.origin!==c.gitOrigin || !['stopped','frozen','conflict'].includes(w.state) ||
      (w.source ? !previous || !ancestorTarget(store,previous,w.source) : w.root!==target.root || w.rootId!==target.rootId)) throw staleIntegration()
    assertWorktreeGrant(store,w)
    const snapshot=merged.snapshots.get(w.id)
    if (!snapshot) throw staleIntegration()
    const {a,inventory,seal}=snapshot, output=workspaceDigest(a)
    const prior=previous?.sources.find(s=>s.id===w.id)
    if (prior && (prior.output!==output || prior.actor!==actor || prior.seal!==seal || prior.directoryId!==w.directoryId)) throw staleIntegration()
    const paths=changesBetween(w.baseline,a)
    c.sources.push({id:w.id,key:w.key,actor,authorization:w.authorization,directoryId:w.directoryId,seal,input:workspaceDigest(w.baseline),output,paths})
    const included=new Set<string>()
    for (let path of paths) {
      while (path && !included.has(path)) {
        included.add(path)
        endpoints.push({ source:w.id, path, original:target.baseline[path]??null, proposed:a[path]??null, target:null })
        const slash=path.lastIndexOf('/')
        path=slash<0?'':path.slice(0,slash)
      }
    }
    saveIntegration(store,c)
    transitionWorkspace(store,w.id,'integrating')
    for (const path of paths) touched.add(path)
    if (merged.conflict?.source===w.id) for (const path of merged.conflict.paths)
      c.conflicts.push({path,source:w.id,reason:merged.conflict.reason ?? 'overlap',
        observed:{original:target.baseline[path]??null,proposed:a[path]??null,target:null}})
    if (stopped(w).seal!==seal || !valid()) throw staleIntegration()
    transitionWorkspace(store,w.id,c.conflicts.length?'conflict':'frozen',{inventory})
    checkpoint?.('applied')
    if (c.conflicts.length) break
  }
  c.manifest=workspaceManifest(target.directory,true,target)
  if (c.conflicts.length) {
    const source=loadWorkspace(store,c.sources.at(-1)!.id)
    for (const item of c.conflicts) {
      item.observed.target=c.manifest[item.path]??null
      if (!merged.conflict?.reason) item.reason=conflictReason(source,item)
    }
    // The accumulated target can contain an earlier contributor's destination
    // while the conflicting proposal has already removed its old name.
    const rename=c.conflicts.some(item=>item.reason==='rename')
    const compared=rename ? endpoints : endpoints.filter(e=>c.conflicts.some(item=>
      item.path===e.path || item.path.startsWith(e.path+'/') || e.path.startsWith(item.path+'/')))
    for (const endpoint of compared) endpoint.target=c.manifest[endpoint.path]??null
    c.conflicts[0]!.endpoints=compared
  }
  c.paths=changesBetween(target.baseline,c.manifest)
  if (c.paths.some(p=>!touched.has(p))) throw staleIntegration()
  if (inherited && (target.rootId!==expectedHead!.rootId ||
      workspaceDigest(target.baseline,false)!==workspaceDigest(expectedHead!.manifest,false) ||
      Object.entries(target.baseline).some(([path,f])=>expectedHead!.mapping?.[path]?.actual!==f.objectId) ||
      !publicationCurrent(store,expectedHead!))) throw staleIntegration()
  assertWorktreeOrigin(c.root,c.gitOrigin)
  c.digest=candidateDigest(c,target)
  c.state=c.conflicts.length?'conflict':'frozen'
  transitionWorkspace(store,target.id,c.state,{inventory:c.manifest})
  store.atomic(()=>{
    if (!valid() || integrationHead(store,c.taskId)?.id!==expectedHead?.id) throw staleIntegration()
    saveIntegration(store,c)
    if (inherited) {
      if (!currentIntegration(store,expectedHead!)) throw staleIntegration()
      store.set('workspace-latest:'+c.taskId,c.id)
      relocateArtifacts(store,c,c.directory)
    } else updateConflicts(store,c)
    if (c.state==='frozen') {
      store.set(pointer(c.taskId),c.id)
      if (previous && previous.state!=='published') saveIntegration(store,{...previous,state:'superseded'})
    }
  })
  checkpoint?.('frozen')
  return c
}

function ancestorTarget(store:Store,c:Integration,source:string):boolean {
  for (let current:Integration|undefined=c;current;current=current.parent?getIntegration(store,current.parent):undefined) {
    if (current.taskId!==c.taskId || current.authorization!==c.authorization) return false
    if (current.targetId===source) return true
  }
  return false
}

/** Re-evaluate the exact target on offer, admission, handoff, launch and receipt. */
export function verificationWorkspace(repo:Repositories,group:TaskGroup,e:ExecutionEnvelope) {
  const c=integrationHead(repo,group.id)
  if (!c) throw new ClusterError(409,'workspace_missing','没有可验收的集成版本。请核对成果登记与集成状态。')
  assertScope(approvedIntegration(group,e),c)
  if (!currentIntegration(repo as Store,c)) throw new ClusterError(409,'workspace_conflict','请先核对未完成的集成或冲突取舍。')
  if (c.state==='published') {
    if (!publicationCurrent(repo,c)) throw new ClusterError(409,'workspace_changed','已写回的文件、依赖或目录身份发生变化，未安排补验。请核对原件后决定是否修订。')
    const target=reviewDirectory(repo as Store,c.targetId,c.taskId,'integrate:'+c.id)
    if (target.directory!==c.directory || target.authorization!==c.authorization || target.sealed!==workspaceDigest(c.manifest) ||
        candidateDigest(c,target)!==c.digest) throw staleIntegration()
  } else {
    if (c.state!=='failed' && c.state!=='frozen') throw staleIntegration()
    assertCandidate(repo as Store,c)
  }
  return c
}

export function proven(c:Integration) {
  const resolved=new Map<string,string>(), covered=new Set<string>()
  // Only a subsequent passing round can resolve a failure. Coverage from a
  // failed or quarantined report is never borrowed for a different path.
  for (const proof of [...c.proofs].reverse()) {
    if (proof.digest!==c.digest) return false
    if (proof.passed) {
      for (const path of proof.paths) covered.add(path)
      for (const id of proof.resolves??[]) resolved.set(id,proof.environment)
    } else if (!proof.incomplete && (!proof.failures?.length || proof.failures.some(id=>resolved.get(id)!==proof.environment))) return false
  }
  return c.proofs.some(p=>p.passed) && c.paths.every(path=>covered.has(path))
}

/** Host only. Call after validating the existing independent review receipt and its tool audit. */
export function recordAcceptance(store:Store,id:string,proof:AcceptanceProof,valid:()=>boolean,complete=true) {
  const c=getIntegration(store,id)
  if (!valid() || integrationHead(store,c.taskId)?.id!==id ||
    c.conversationId || proof.kind || !c.nativeGit || !['frozen','failed','published'].includes(c.state) ||
    !currentIntegration(store,c) || proof.digest!==c.digest || !proof.environment || !proof.evidence || !proof.reviewer || !proof.assignment ||
    c.sources.some(s=>s.actor===proof.reviewer || s.key===proof.assignment) ||
    proof.paths.some(p=>!c.paths.includes(p)) || c.proofs.some(p=>p.assignment===proof.assignment)) throw staleIntegration()
  if (proof.resolves?.length || c.state==='published') {
    const state=store.cluster.deliveries.get(c.taskId)
    const receipt=state?.receipts?.find(r=>r.assignment_id===proof.assignment && r.agent_id===proof.reviewer)
    if (!state || !receipt || receipt.review_reason || receipt.report_state!=='ready') throw staleIntegration()
    const ticket=store.tickets.get(receipt.ticket_id)
    if (receipt.supplement_for) {
      const target=ticket?.cluster?.supplement?.round?.workspace
      if (target?.id!==id || target.digest!==c.digest || target.published!==(c.state==='published')) throw staleIntegration()
    } else {
      // A controller-requested rework runs in a fresh worktree, not the original
      // verifier's supplemental loan. It cannot authorize a published target.
      const attempt=ticket?.assignments.at(-1)
      if (c.state!=='failed' || !proof.passed || proof.incomplete || ticket?.cluster?.supplement ||
          ticket?.cluster?.taskGroupId!==c.taskId || ticket.cluster.planHash!==c.planHash || receipt.plan_hash!==c.planHash ||
          ticket.ended?.outcome!=='completed' || attempt?.id!==proof.assignment || !attempt.reworkFeedback ||
          attempt.report?.state!=='ready' || attempt.native?.state!=='completed' || !attempt.native.workspace ||
          proof.resolves?.some(link=>!c.proofs.some(p=>!p.passed && p.digest===c.digest &&
            p.environment===proof.environment && p.failures?.includes(link)))) throw staleIntegration()
      const work=loadWorkspace(store,attempt.native.workspace.id)
      if (work.key!==proof.assignment || work.source!==c.targetId || work.authorization!==c.authorization) throw staleIntegration()
    }
    // Delivery derived these links after checking the handoff and replacement
    // lineage. Only explained passes from this independent receipt may use them.
    const links=new Set([...state.checks,...state.scenarios??[]].flatMap(item=>
      item.assignment_id===proof.assignment && item.ticket_id===receipt.ticket_id && item.plan_hash===receipt.plan_hash &&
      item.agent_id===proof.reviewer && item.status==='passed' && item.resolution && !item.review_reason ? item.resolves??[] : []))
    for (const row of workspaceObservations(state.receipts)) {
      if (row.receipt.id===receipt.id && row.digest===c.digest) for (const link of row.resolves) links.add(link)
    }
    if (proof.resolves?.some(link=>!links.has(link))) throw staleIntegration()
  }
  if (c.state==='published') {
    if (!publicationCurrent(store,c)) throw staleIntegration()
  } else assertCandidate(store,c)
  c.proofs.push(proof)
  if (c.state!=='published') {
    if (!proof.passed && !proof.incomplete) c.state='failed'
    else if (proof.passed && complete && proven(c)) c.state='verified'
  }
  return saveIntegration(store,c)
}

/** Resolve the current logical version, retaining the immutable approved envelope. */
export function artifactEnvelope(repo:Repositories,group:TaskGroup) {
  const e=repo.cluster!.envelopes.get(group.envelope_id!)!
  if (e?.workspace_mode!=='isolated') return e
  const c=integrationHead(repo,group.id)
  if (!c || c.state==='published' || c.grantId!==group.grant_id) return e
  assertScope(approvedIntegration(group,e),c)
  return {...e,working_directory:c.directory}
}

/** A newly added module can shadow a reviewed dependency. Use the same positive
 * pathspecs as intake, allowing the batch's additions throughout publication. */
export function assertMissingInputs(c:Integration,expected:WorkspaceManifest) {
  // Explicit files already have identity and byte checks. Only a directory
  // or a missing dependency can introduce an additional input.
  const selected=c.inputPaths?.filter(path=>path!=='.' && expected[path]?.kind!=='file' && c.manifest[path]?.kind!=='file')
  if (!selected?.length) return
  const known=(name:string)=>!!expected[name] || !!c.manifest[name]
  if (nativeUntracked(c.root,selected,known).length) throw staleIntegration()
}

/** Bind reviewed directories without enumerating unrelated working-tree files. */
export function directoryDigest(c:Integration) {
  if (!c.nativeGit) throw staleIntegration()
  checkedDirectory(c.root,c.rootId)
  assertMissingInputs(c,c.manifest)
  const entries:string[][]=[['',c.rootId]]
  for (const path of Object.keys(c.manifest).sort()) if (c.manifest[path]!.kind==='directory') {
    const id=c.mapping?.[path]?.actual
    if (!id) throw staleIntegration()
    checkedDirectory(join(c.root,path),id)
    entries.push([path+'/',id])
  }
  return hashInputs(entries)
}

/** Final decisions cannot reuse a reviewed dependency after replacement or removal. */
export function publicationCurrent(repo:Repositories,c:Integration) {
  if (c.state!=='published' || !c.mapping || !currentIntegration(repo as Store,c)) return false
  try {
    if (!c.nativeGit || !c.gitOrigin || !c.worktreeGrant || c.conversationId) return false
    assertWorktreeOrigin(c.root,c.gitOrigin)
    if (!c.directoryDigest || c.directoryDigest!==directoryDigest(c)) return false
    for (const [path,entry] of Object.entries(c.manifest)) {
      const target=join(c.root,path), actual=c.mapping[path]?.actual
      if (!actual || (lstatSync(target).mode & 0o777)!==entry.mode) return false
      if (entry.kind==='directory') checkedDirectory(target,actual)
      else if (fileObjectId(target)!==actual || fingerprint(locateFile(c.root,path).path).sha256!==entry.sha256 ||
          fileObjectId(target)!==actual) return false
    }
    return !c.paths.some(p=>!c.manifest[p] && lstatSync(join(c.root,p),{throwIfNoEntry:false})) &&
      c.directoryDigest===directoryDigest(c)
  } catch { return false }
}

/** Only relocate a registered version when the complete byte identity matches. */
export function relocateArtifacts(store:Store,c:Integration,directory:string) {
  const state=store.cluster.deliveries.get(c.taskId)
  if (!state) return
  const seen=new Set<string>()
  for (const f of [...state.artifacts].reverse()) {
    if (!f.file || f.file.invalidated_at || !f.path || state.archived_artifact_ids?.includes(f.id)) continue
    const key=f.file.relative_path.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const next=c.manifest[f.file.relative_path]
    if (!next || next.sha256!==f.sha256 || next.bytes!==f.bytes) continue
    const file=locateFile(directory,f.file.relative_path).path
    const object=fileObjectId(file)
    if (fingerprint(file).sha256!==f.sha256 || fileObjectId(file)!==object) throw staleIntegration()
    f.file={...f.file,root_id:fileRootId(directory,'project'),object_id:object,observed_identity:fileIdentity(file)}
  }
  store.cluster.deliveries.save(c.taskId,state)
}
