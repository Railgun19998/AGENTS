/** Dispatcher bridge. Only the approved local workspace mode permits a private writable tree. */
import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Store } from '../app/store.ts'
import type { Assignment } from '../core/model.ts'
import { fileIdentity, fileObjectId, fingerprint, locateFile, canonical } from '../cluster/file-storage.ts'
import { TaskDelivery } from '../cluster/delivery.ts'
import { reportReviewProof, reportsOnly, staleReport } from '../cluster/workspace-reports.ts'
import { workspaceObservations, type VerificationRound } from '../cluster/delivery-model.ts'
import { checkedDirectory } from '../cluster/workspace-files.ts'
import { assertWorktree } from '../cluster/workspace-worktree.ts'
import { ClusterError, independentVerification, writePaths, type ExecutionEnvelope, type PlanStep, type TaskGroup } from '../cluster/model.ts'
import { approvedIntegration, assertCandidate, assertScope, hashInputs, inheritPublication, integrateWorkspaces, integrationHead,
  recordAcceptance, relocateArtifacts, staleIntegration, verificationWorkspace, type Integration } from '../cluster/workspace-integration.ts'
import { archiveWorkspaceReport, loadWorkspace, referenceWorkspace, sealWorkspace, prepareWorkspace,
  transitionWorkspace, workspaceManifest, workspaceDigest, type Workspace } from '../cluster/workspace-store.ts'
import { publishWhenReady } from '../cluster/workspace-publish.ts'
import { changesBetween } from '../cluster/workspace-merge.ts'

export type IsolatedAttempt={
  work:Workspace; candidate?:Integration; actor:string; verifier:boolean; draft?:import('../cluster/workspace-store.ts').WorkspaceDraft
  assignmentId?:string
  reportOnly?:boolean
  borrowed?:{work:Workspace;candidate?:Integration;thread:string;turn:string;targetReleased?:boolean}
}

/** New and resumed attempts share the same grant-bound input, including a
 * supplement reading the original after publication. */
export function attemptInput(store:Store,group:TaskGroup,e:ExecutionEnvelope,step:PlanStep,
  target?:VerificationRound['workspace']) {
  const scope=approvedIntegration(group,e)
  const verifier=independentVerification(step)
  const reports=verifier && !target && reportsOnly(store,group,new TaskDelivery(store,()=> '').candidates(group.id))
  const current=verifier ? reports ? undefined : verificationWorkspace(store,group,e) : integrationHead(store,group.id)
  const candidate=(!verifier && current?.state==='published') || current?.grantId!==scope.grantId ? undefined : current
  const published=candidate?.state==='published'
  if (target && (candidate?.id!==target.id || candidate.digest!==target.digest || target.published!==published) ||
      published && !target) throw staleIntegration()
  if (candidate && !verifier) {
    assertScope(scope,candidate)
    if (!['frozen','failed'].includes(candidate.state)) throw staleIntegration()
    assertCandidate(store,candidate)
  }
  const root=published ? scope.root : candidate?.directory??scope.root
  const writes=writePaths(step,e.tools.includes('native-read-only'))
  if (published && writes.length) throw staleIntegration()
  return {scope,candidate,root,writes,verifier,published}
}
export function prepareAttempt(store:Store,group:TaskGroup,e:ExecutionEnvelope,step:PlanStep,key:string,actor:string,valid:()=>boolean,
  target?:VerificationRound['workspace']) {
  if (!target && independentVerification(step)) {
    const plan=store.cluster.plans.get(group.plan_id!)
    const prior=plan?.inherited_publication
    if (prior && integrationHead(store,group.id)?.grantId!==group.grant_id) {
      const actual=new TaskDelivery(store,()=> '').inheritedPublication(group,plan!,e)
      if (!actual || actual.id!==prior.id || actual.basis!==prior.basis) throw staleIntegration()
      inheritPublication(store,group,e,prior.id,valid)
    }
  }
  const {scope,candidate,root,writes,verifier,published}=attemptInput(store,group,e,step,target)
  const work=prepareWorkspace(store,{...scope,root,key,writes,valid})
  if (candidate && (workspaceDigest(work.baseline,!published)!==workspaceDigest(candidate.manifest,!published) ||
    published && (work.rootId!==candidate.rootId || Object.entries(work.baseline).some(([name,entry])=>
      candidate.mapping?.[name]?.actual!==entry.objectId) || verificationWorkspace(store,group,e).id!==candidate.id))) throw staleIntegration()
  return {work,candidate,actor,verifier,assignmentId:key}
}

/** Reuse only the verifier's own sealed, read-only Worktree. Its assignment key,
 * handoff and original seal never become properties of the supplemental run. */
export function borrowVerification(store:Store,group:TaskGroup,e:ExecutionEnvelope,step:PlanStep,key:string,actor:string,
  valid:()=>boolean,target:VerificationRound['workspace'],source:Assignment):IsolatedAttempt {
  const {candidate,verifier,writes}=attemptInput(store,group,e,step,target)
  const native=source.native
  if (!valid() || !!target!==!!candidate || !verifier || writes.length || !key || key===source.id ||
      !native?.workspace || !native.thread_id || !native.turn_id) throw staleIntegration()
  const work=loadWorkspace(store,native.workspace.id)
  if (work.key!==source.id || work.taskId!==group.id || work.projectId!==group.project_id || work.owner!==group.owner ||
      work.authorization!==e.hash || !candidate && (work.source || work.root!==canonical(e.working_directory))) throw staleIntegration()
  const a={work,candidate,actor,verifier,assignmentId:key,
    borrowed:{work,candidate,thread:native.thread_id,turn:native.turn_id}}
  verifyBorrow(store,a,candidate)
  if (!valid()) throw staleIntegration()
  return a
}

/** An active scratch child is the only exception to a complete inventory.
 * The ordinary working-tree scanner omits build products. Check membership
 * before accepting the report so those omissions cannot hide new writes. */
function inspectBorrowedTree(store:Store,w:Workspace,key:string,ticketId?:string,during=false) {
  const scratch=store.get<{taskId:string;ticketId:string;assignmentId:string;path:string}>('verify-scratch:'+key)
  if (!scratch) return workspaceManifest(w.directory,true,w)
  if (!during || scratch.assignmentId!==key || scratch.taskId!==w.taskId || scratch.ticketId!==ticketId) throw staleIntegration()
  const parent=join(w.directory,'.agents-verify')
  checkedDirectory(parent)
  for (const name of readdirSync(parent)) {
    if ('.agents-verify/'+name!==scratch.path) throw staleIntegration()
    checkedDirectory(join(parent,name))
  }
  const files=workspaceManifest(w.directory,true,w,true)
  const checkChildren=(path:string,id:string)=>{
    const dir=join(w.directory,path)
    checkedDirectory(dir,id)
    for (const name of readdirSync(dir)) {
      if (!path && (name==='.agents-verify' || name==='.git' && w.worktree)) continue
      if (!Object.hasOwn(files,path?path+'/'+name:name)) throw staleIntegration()
    }
    checkedDirectory(dir,id)
  }
  checkChildren('',w.directoryId)
  for (const [path,entry] of Object.entries(files)) if (entry.kind==='directory') checkChildren(path,entry.objectId)
  return files
}

/** verificationResumeSource authorizes the worker and the original handoff.
 * Recheck the live endpoints, outstanding operations and physical trees here. */
function verifyBorrow(store:Store,a:IsolatedAttempt,c:Integration | undefined,
  ticketId?:string,during=false) {
  const prior=a.borrowed!, key=a.assignmentId!
  if (c?.id!==prior.candidate?.id || c?.digest!==prior.candidate?.digest || c?.targetId!==prior.candidate?.targetId ||
      c?.state!==prior.candidate?.state || c?.rootId!==prior.candidate?.rootId) throw staleIntegration()
  const w=loadWorkspace(store,prior.work.id), target=c && loadWorkspace(store,c.targetId)
  const original=w.attempt && store.tickets.get(w.attempt.ticketId), source=original?.assignments.at(-1), native=source?.native
  if (!w.taskId || !w.attempt?.settled || !original?.cluster || original.cluster.taskGroupId!==w.taskId ||
      source?.id!==w.key || native?.state!=='completed' || native.exit_unknown || native.late_receipt ||
      native.requests?.some(r=>r.state==='pending') || native.workspace?.id!==w.id || native.workspace.projectRootId!==(c?.rootId??w.rootId) ||
      native.thread_id!==prior.thread || native.turn_id!==prior.turn || store.get('native-peer-pending:'+w.key) ||
      store.get('native-exit-hold:'+w.key) || store.get('native-recovery:'+w.key)) throw staleIntegration()
  if (ticketId) {
    const ticket=store.tickets.get(ticketId), round=ticket?.cluster?.supplement?.round
    const assignment=ticket?.assignments.at(-1)
    const receipt=store.cluster.deliveries.get(w.taskId)?.receipts?.find(r=>r.assignment_id===w.key && r.ticket_id===original.id)
    if (assignment?.id!==key || !round || round.ticket_id!==original.id || round.assignment_id!==w.key ||
        round.step_id!==original.cluster.stepId || round.workspace?.id!==c?.id || round.workspace?.digest!==c?.digest ||
        !receipt || receipt.review_reason || receipt.agent_id!==a.actor ||
        round.workspace?.published!==(c && c.state==='published') || !isDeepStrictEqual(round.inputs,receipt.inputs) ||
        !w.refs.includes('verification:'+key) || target && !target.refs.includes('verification:'+key)) throw staleIntegration()
    if (!during && (assignment.state!=='ended' || assignment.report?.state!=='ready' ||
        assignment.native?.state!=='completed' || assignment.native.exit_unknown || assignment.native.late_receipt ||
        assignment.native.requests?.some(r=>r.state==='pending') || store.get('native-exit-hold:'+key) ||
        store.get('native-peer-pending:'+key) || store.get('native-recovery:'+key))) throw staleIntegration()
  }
  if (!w.parentId || !w.directoryId || !w.native || !w.worktree || w.taskId!==prior.work.taskId || w.owner!==prior.work.owner ||
      w.projectId!==prior.work.projectId || w.authorization!==prior.work.authorization || w.rootId!==prior.work.rootId ||
      w.key!==prior.work.key || w.directory!==prior.work.directory || w.directoryId!==prior.work.directoryId ||
      w.state!=='delivered' || w.writes.length || !w.inventory || !w.sealed || w.sealed!==prior.work.sealed ||
      w.sealed!==w.copySeal || workspaceDigest(w.inventory)!==w.sealed || w.source!==target?.id ||
      w.refs.some(ref=>ref!=='verification:'+key)) throw staleIntegration()
  checkAttempt(a)
  if (c && target) {
    const manifest=workspaceDigest(c.manifest)
    if ([w,target].some(t=>t.taskId!==c.taskId || t.owner!==c.owner || t.authorization!==c.authorization ||
        t.projectId!==c.projectId || !t.parentId || !t.directoryId || !t.native || !t.worktree) ||
        w.root!==canonical(c.directory) || w.rootId!==target.directoryId || workspaceDigest(w.baseline)!==manifest ||
        target.root!==c.root || target.rootId!==c.rootId || target.directory!==c.directory ||
        (c.state==='published' ? target.state!=='delivered' || target.sealed!==manifest ||
          Object.entries(c.manifest).some(([p,f])=>c.mapping?.[p]?.candidate!==f.objectId) : target.state!=='frozen'))
      throw staleIntegration()
    checkedDirectory(dirname(target.directory),target.parentId)
    if (workspaceDigest(workspaceManifest(c.directory,true,target))!==manifest) throw staleIntegration()
  } else if (!w.attempt.reviewProof || w.root!==prior.work.root) throw staleReport()
  const files=inspectBorrowedTree(store,w,key,ticketId,during)
  if (workspaceDigest(files)!==w.sealed || workspaceDigest(files,false)!==workspaceDigest(w.baseline,false)) throw staleIntegration()
  checkAttempt(a)
}

export function checkAttempt(a:IsolatedAttempt, active=false) {
  if (!a.work.native || !a.work.worktree) throw staleIntegration()
  if (!active) assertWorktree(a.work.worktree)
  checkedDirectory(dirname(a.work.directory),a.work.parentId)
  checkedDirectory(a.work.directory,a.work.directoryId)
  checkedDirectory(a.work.root,a.work.rootId)
  if (a.borrowed?.candidate) checkedDirectory(a.borrowed.candidate.root,a.borrowed.candidate.rootId)
}

export function attemptHandoff(w:Workspace,path:string,sha:string) {
  const file=locateFile(w.directory,path).path
  const object_id=fileObjectId(file)
  if (fingerprint(file).sha256!==sha || object_id!==fileObjectId(file)) throw staleIntegration()
  return {path:file,host_path:file,command_path:file,object_id,identity:fileIdentity(file)}
}

export function sealAttempt(store:Store,group:TaskGroup,e:ExecutionEnvelope,a:IsolatedAttempt,valid:()=>boolean,
  attempt:NonNullable<Workspace['attempt']>, reportOnly=false) {
  const scope=approvedIntegration(group,e)
  checkAttempt(a)
  if (!valid()) throw staleIntegration()
  if (a.borrowed) {
    const current=a.candidate && verificationWorkspace(store,group,e)
    if (!attempt.settled) throw staleIntegration()
    verifyBorrow(store,a,current,attempt.ticketId,true)
    return current
  }
  const inventory=a.verifier ? inspectBorrowedTree(store,a.work,a.work.key,attempt.ticketId,true) :
    !a.work.writes.length || reportOnly ? workspaceManifest(a.work.directory,true,a.work) : undefined
  const work=a.work=transitionWorkspace(store,a.work.id,'stopped',{attempt,inventory})
  const current=integrationHead(store,group.id)
  if (a.verifier) {
    const candidate=a.candidate
    if (candidate && (!current || current.id!==candidate.id || current.digest!==candidate.digest ||
        verificationWorkspace(store,group,e).id!==current.id)) throw staleIntegration()
    if (!candidate && current?.grantId===group.grant_id) throw staleReport()
    const actual=candidate ? inventory! : inspectBorrowedTree(store,work,work.key,attempt.ticketId,true)
    if ((candidate?.state==='published' || !work.writes.length) && workspaceDigest(actual)!==work.copySeal)
      throw staleIntegration()
    const allowed=work.writes.map(p=>canonical(join(work.directory,p)))
    for (const path of changesBetween(work.baseline,actual)) {
      const target=canonical(join(work.directory,path))
      if (candidate?.paths.includes(path) || !allowed.some(p=>target===p || target.startsWith(p+requireSeparator())))
        throw new ClusterError(409,'verifier_changed_artifacts','独立验收工作树存在未经授权的变更，禁止采信。')
    }
    return candidate
  }
  if (!work.writes.length || reportOnly && inventory && workspaceDigest(inventory)===work.copySeal) {
    if (workspaceDigest(inventory!)!==work.copySeal) throw staleIntegration()
    a.reportOnly=true
    return
  }
  const prior=current?.state==='published'||current?.grantId!==scope.grantId?[]:current?.sources??[]
  const ordered=[...prior.map(({id,actor})=>({id,actor})),{id:work.id,actor:a.actor}]
  const candidate=integrateWorkspaces(store,scope,ordered,valid)
  if (candidate.conflicts.length) {
    const paths=candidate.conflicts.slice(0,6).map(c=>c.path).join('、')
    throw new ClusterError(409,'workspace_conflict','集成冲突，原件未写回，已保留各版本。请按需求安排修复或核对取舍。涉及 '+paths)
  }
  relocateArtifacts(store,candidate,candidate.directory)
  return candidate
}
function requireSeparator(){return process.platform==='win32'?'\\':'/'}

/** Use the host's existing formal acceptance, incidents, report, ticket and continuity checks.
 * Only current independently reviewed outputs can become original files. */
export async function finishAttempt(store:Store,group:TaskGroup,e:ExecutionEnvelope,a:IsolatedAttempt,signal:AbortSignal) {
  if (!a.verifier && a.reportOnly && !signal.aborted) {
    archiveWorkspaceReport(store,a.work.id)
    return
  }
  if (!a.verifier) return
  const candidate=a.candidate
  const latest=store.cluster.groups.get(group.id)!
  const delivery=new TaskDelivery(store,()=>new Date().toISOString())
  const state=delivery.state(group.id)
  const key=a.assignmentId??a.work.key
  const receipt=state.receipts?.find(r=>r.assignment_id===key && r.agent_id===a.actor)
  if (!receipt || receipt.review_reason || receipt.report_state!=='ready' || receipt.plan_hash!==e.plan_hash) return
  if (!candidate) {
    if (!receipt.report_basis || signal.aborted) throw staleReport()
    if (a.borrowed) verifyBorrow(store,a,undefined,receipt.ticket_id)
    else sealWorkspace(store,a.work.id,{directoryId:a.work.directoryId,seal:workspaceDigest(a.work.inventory!),
      reviewProof:reportReviewProof(receipt,state,e)})
    return
  }
  if (a.borrowed) verifyBorrow(store,a,verificationWorkspace(store,latest,e),receipt.ticket_id)
  const checks=state.checks.filter(c=>c.assignment_id===key)
  const extra=workspaceObservations(state.receipts).filter(row=>row.receipt.id===receipt.id)
  const scenarios=state.scenarios?.filter(s=>s.assignment_id===key)??[]
  const observed=[...checks,...scenarios]
  const passed=checks.length>0 && checks.every(c=>c.status==='passed') && extra.every(c=>c.status==='passed') &&
    !scenarios.some(s=>s.status==='failed') && !observed.some(item=>item.review_reason)
  const failures=observed.filter(item=>item.status==='failed' && !item.review_reason).map(item=>item.id)
  failures.push(...extra.filter(item=>item.status==='failed').map(item=>item.id))
  // Pending observations do not supply any proof. A later complete round may
  // cover them, but still has to resolve every actual counterexample.
  const incomplete=!passed && !observed.some(item=>item.status==='failed' || item.review_reason) &&
    extra.every(c=>c.status==='passed')
  const links=observed.flatMap(item=>item.status==='passed' && !item.review_reason && item.resolution ? item.resolves??[] : [])
  links.push(...extra.flatMap(item=>item.resolves))
  // Delivery may also link failures of a replaced file generation. Only the
  // counterexamples recorded against this exact candidate belong to its proof.
  const resolves=links.filter(id=>candidate.proofs.some(p=>p.failures?.includes(id)))
  const valid=()=>{
    const g=store.cluster.groups.get(group.id), grant=store.cluster.grants.get(candidate.grantId)
    const project=store.cluster.projects.get(candidate.projectId)
    return !!g && !['cancelling','cancelled','completed'].includes(g.stage) && !signal.aborted && !g.deleted_at && !g.paused && !g.pending_revision && g.grant_id===candidate.grantId &&
      g.project_id===candidate.projectId && g.plan_id===group.plan_id && g.envelope_id===e.id &&
      g.owner===candidate.owner && !!grant && !grant.revoked_at && grant.envelope_hash===e.hash &&
      grant.plan_hash===candidate.planHash && !!project?.working_directory && !project.deleted_at &&
      project.owner===g.owner && canonical(project.working_directory)===candidate.root &&
      hashInputs(project.environment??{kind:'local'})===hashInputs(e.environment??{kind:'local'}) &&
      store.cluster.approvals.list(g.id).some(r=>r.id===grant.approval_id && r.decision==='approve' && r.target_hash===e.hash)
  }
  const covered=new Set(checks.filter(c=>c.status==='passed' && !c.review_reason)
    .map(c=>state.artifacts.find(f=>f.id===c.artifact_id && f.sha256===c.sha256)?.path))
  for (const check of extra) {
    if (check.digest!==candidate.digest || !candidate.paths.includes(check.path) ||
      check.state!==(candidate.manifest[check.path]?.kind??'absent')) throw staleIntegration()
    if (check.status==='passed') covered.add(check.path)
  }
  // A file check covers incidental parents. A directory named in the approved
  // write scope has its own review target and needs a matching observation.
  const plan=store.cluster.plans.get(group.plan_id!)
  if (!plan || plan.hash!==e.plan_hash) throw staleIntegration()
  const declared=new Set(plan.steps.filter(s=>!independentVerification(s)).flatMap(s=>writePaths(s))
    .map(path=>canonical(join(candidate.root,path))))
  const paths=candidate.paths.filter(p=>covered.has(p) || candidate.manifest[p]?.kind==='directory' &&
    !declared.has(canonical(join(candidate.root,p))) && [...covered].some(child=>child?.startsWith(p+'/')))
  const proof={reviewer:a.actor,assignment:key,digest:candidate.digest,environment:hashInputs([e.environment??'local',process.platform,process.arch]),
    evidence:hashInputs([receipt,checks,scenarios]),paths,passed,
    ...(incomplete ? {incomplete:true as const} : {}),
    ...(failures.length ? {failures} : {}),
    ...(passed && resolves.length ? {resolves} : {})}
  // One receipt can cover every path before a second required reviewer runs.
  // Record it, keeping the generation frozen until all formal checks agree.
  const decision=passed && delivery.inspectDelivery(latest)
  const complete=!!decision && typeof decision!=='string' && !decision.warnings.length && !!decision.reported &&
    decision.receipts.includes(receipt.id)
  const result=recordAcceptance(store,candidate.id,proof,valid,complete)
  if (!a.borrowed) sealWorkspace(store,a.work.id,{directoryId:a.work.directoryId,seal:workspaceDigest(a.work.inventory!)})
  if (!complete || result.state!=='verified') return
  if (a.borrowed) {
    // At verified the integration itself protects the frozen target through
    // publication. Retaining our extra read reference would prevent safe
    // cleanup of the staged originals after the atomic file replacements.
    referenceWorkspace(store,candidate.targetId,'verification:'+key,false)
    a.borrowed.targetReleased=true
  }
  await publishWhenReady(store,candidate.id,valid,signal)
}
