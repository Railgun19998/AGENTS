/** A verifier may write an approved report, but never register it as an accepted
 * artifact. Reconcile competing observations only with independent host receipts. */
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Store } from '../app/store.ts'
import type { Repositories } from '../core/ports.ts'
import type { TaskDeliveryState, VerificationIncident, VerificationReceipt } from './delivery-model.ts'
import { currentEvidence, executionPlan, sameWorkItem } from './continuity.ts'
import { digest } from './engine.ts'
import { observedAdditions, type FileChangeSummary } from './file-changes.ts'
import { projectFileScope, projectHostPath } from './file-handoff.ts'
import { canonical, fileIdentity, fileObjectId, fingerprint, locateFile } from './file-storage.ts'
import { independentVerification, type ClusterEvent, type ExecutionEnvelope, type TaskGroup } from './model.ts'
import { executionBoundary } from './plan-revision.ts'

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
type Peer = NonNullable<VerificationIncident['peer']>
type Write = NonNullable<Peer['writes']>[number]
type Edit = { item_id: string; paths: string[] }
const safeId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,192}$/.test(id)
export function reportVersion(root: string, path: string) {
  const file = locateFile(root, path), object_id = fileObjectId(file.path), identity = fileIdentity(file.path)
  const { birthtimeMs, mtimeMs, ctimeMs } = lstatSync(file.path)
  const version = fingerprint(file.path), current = locateFile(root, path)
  if (fileObjectId(current.path) !== object_id || fileIdentity(current.path) !== identity) throw new Error('报告文件身份已变化')
  return { ...version, object_id, observed_identity: identity, birthtimeMs, mtimeMs, ctimeMs }
}

/** Called only after a successful audit. Match actual local edits (including
 * ACP/Claude) before adapters discard argument details. No raw inputs survive. */
export function writtenReports(scope: ExecutionEnvelope, own: string[], edits: Edit[], changes?: FileChangeSummary) {
  if (!edits.length || !changes || changes.partial) return []
  const root = scope.working_directory
  return changes.files.flatMap(({ path, kind, bytes }) => {
    if (kind !== 'added') return []
    try {
      const target = projectFileScope(root, path)
      if (!own.includes(target)) return []
      const calls = edits.filter(edit => edit.paths.some(p => {
        try { return projectFileScope(root, projectHostPath(root, p, scope.environment)) === target }
        catch { return false }
      }))
      if (!calls.length || !calls.every(call => safeId(call.item_id))) return []
      const version = reportVersion(root, path)
      return bytes === version.bytes ? [{ path, bytes, object_id: version.object_id, sha256: version.sha256,
        item_ids: calls.map(call => call.item_id) }] : []
    } catch { return [] }
  })
}

/** Resolve the original approved plan, even if this ticket has since been
 * superseded. Revoked grants may identify earlier work but cannot authorize it. */
function attempt(repo: Repositories, group: TaskGroup, root: string, receipt: VerificationReceipt, clean: boolean) {
  const records = repo.cluster!, ticket = repo.tickets.get(receipt.ticket_id), link = ticket?.cluster
  const run = ticket?.assignments.at(-1), native = run?.native, exec = native?.execution
  if (!ticket || !link || link.taskGroupId !== group.id || link.supplement || link.planHash !== receipt.plan_hash ||
      ticket.ended?.outcome !== 'completed' || !run?.startedAt || !run.endedAt || run.state !== 'ended' ||
      run.id !== receipt.assignment_id || run.report?.state !== 'ready' || receipt.report_state !== 'ready' ||
      clean && receipt.review_reason || native?.state !== 'completed' || native.exit_unknown || !exec ||
      !native.thread_id || !native.turn_id || native.requests?.some(r => r.state === 'pending')) return
  const { startedAt } = run
  const plan = executionPlan(records, ticket, run), scope = records.envelopes.get(exec.envelope_id)
  const grant = records.grants.get(exec.grant_id), step = plan?.steps.find(s => s.id === link.stepId)
  const member = scope?.bindings?.find(b => b.step_id === link.stepId)?.configuration
  if (!plan || !scope || !grant || !step || !independentVerification(step) || !member ||
      member.agent.role !== 'verifier' || member.agent.id !== receipt.agent_id || digest(member) !== native.configuration_hash ||
      canonical(scope.working_directory) !== canonical(root) || scope.tools.includes('native-read-only') ||
      digest(executionBoundary(scope)) !== digest(executionBoundary(grant.scope)) ||
      !(grant.created_at <= run.startedAt && run.startedAt <= receipt.created_at && receipt.created_at <= run.endedAt) ||
      grant.revoked_at && grant.revoked_at <= run.endedAt ||
      !records.approvals.list(group.id).some(a => a.id === grant.approval_id && a.stage === 'execution' &&
        a.actor === group.owner && a.decision === 'approve' && a.target_hash === scope.hash && a.at <= startedAt)) return
  return { ticket, run, native, plan, step, receipt, start: Date.parse(run.startedAt), end: Date.parse(run.endedAt) }
}
type Attempt = NonNullable<ReturnType<typeof attempt>>
type Item = { id: string; type: string; status: string; startedAtMs?: number; completedAtMs?: number
  command?: string; cwd?: string; exitCode?: number; aggregatedOutput?: string
  changes?: { path: string; kind: { type: string }; diff: string }[] }
type ToolEvent = ClusterEvent & { data: { item: Item } }
const isTool = (e: ClusterEvent): e is ToolEvent => e.type === 'native.item/started' || e.type === 'native.item/completed'
const belongs = (e: ClusterEvent, a: Attempt) => e.data.ticket_id === a.ticket.id && e.data.assignment_id === a.run.id
const inside = (time: number, start: number, end: number) => time >= start && time < end + 1

/** The text of a command alone is never an attribution. Older adapters sometimes
 * supplied a command receipt instead of a fileChange. Require a successful pair,
 * the exact path and a single resulting digest, plus matching host observations. */
function writesPath(item: Item, root: string, path: string, assignment: string) {
  const target = canonical(resolve(root, path))
  if (item.type === 'fileChange') return item.changes?.some(c => canonical(resolve(root, c.path)) === target)
  if (item.type !== 'commandExecution' || !item.command || !item.cwd || canonical(item.cwd) !== canonical(root)) return false
  const command = item.command.replaceAll('\\', '/')
  const scratch = command.includes('.agents-verify/' + assignment + '-') && /\b(?:Set-Location|cd)\b/i.test(command)
  const matches = (p: string) => p.startsWith('../')
    ? scratch && p.startsWith('../../') && canonical(resolve(root, '.agents-verify', assignment, p)) === target
    : canonical(resolve(root, p)) === target
  // A readback hash for one file and a write to a different file in the same
  // command are not a match. Only recognize unambiguous literal destinations.
  const destinations = command.matchAll(/(?:^|[;\n|])\s*(?:Set-Content|Add-Content|Out-File)\s+(?:-Encoding\s+[\w-]+\s+)?(?:-(?:LiteralPath|FilePath|Path)\s+)?['"]?([^\s'";|]+)/gim)
  if (Array.from(destinations).some(m => matches(m[1]!))) return true
  for (const [, variable, destination] of command.matchAll(/^\s*([A-Za-z_]\w*)\s*=\s*Path\(\s*['"]([^'"\r\n]+)['"]\s*\)/gm)) {
    if (!matches(destination!)) continue
    const write = new RegExp('\\b' + variable + '\\.(?:write_(?:text|bytes)\\(|open\\(\\s*["\'][wa]b?["\'])')
    if (write.test(command)) return true
  }
  return false
}
function pairedWrite(tool: ToolEvent[], owner: Attempt, end: ToolEvent) {
  const item = end.data.item, pair = tool.filter(e => e.data.item.id === item.id), start = pair[0]
  if (!safeId(item.id) || pair.length !== 2 || start?.type !== 'native.item/started' || pair[1] !== end ||
      pair.some(e => e.data.threadId !== owner.native.thread_id || e.data.turnId !== owner.native.turn_id ||
        e.data.step_id !== owner.step.id || !inside(Date.parse(e.at), owner.start, owner.end)) ||
      start.data.item.type !== item.type || start.data.item.status !== 'inProgress' || item.status !== 'completed' ||
      start.data.item.command !== item.command || start.data.item.cwd !== item.cwd ||
      JSON.stringify(start.data.item.changes) !== JSON.stringify(item.changes)) return
  const from = item.startedAtMs ?? Date.parse(start.at), until = item.completedAtMs ?? Date.parse(end.at)
  if (!(owner.start <= from && from <= until && until <= owner.end)) return
  return { item, from, until, at: end.at }
}
function legacyWrite(events: ClusterEvent[], owner: Attempt, root: string, path: string) {
  const tool = events.filter(isTool).filter(e => belongs(e, owner))
  const hits = tool.filter(e => e.type === 'native.item/completed' && writesPath(e.data.item, root, path, owner.run.id))
  const pair = hits.length === 1 && pairedWrite(tool, owner, hits[0]!)
  if (!pair) return
  const { item } = pair
  let sha256: string
  if (item.type === 'fileChange') {
    const change = item.changes?.find(c => canonical(resolve(root, c.path)) === canonical(resolve(root, path)))
    if (change?.kind.type !== 'add' || typeof change.diff !== 'string') return
    sha256 = hash(change.diff)
  } else {
    const hashes = item.aggregatedOutput?.match(/\b[a-f0-9]{64}\b/gi)
    if (item.exitCode !== 0 || hashes?.length !== 1) return
    sha256 = hashes[0]!.toLowerCase()
  }
  return { ...pair, sha256 }
}

function reviewIncident(repo: Repositories, group: TaskGroup, state: TaskDeliveryState, root: string, events: ClusterEvent[],
  attempts: Attempt[], incident: VerificationIncident, observed: ReturnType<typeof observedAdditions>) {
  const path = incident.path, target = projectFileScope(root, path), candidate = incident.observation
  const observer = attempts.find(a => a.ticket.id === incident.ticket_id && a.run.id === incident.assignment_id &&
    a.receipt.agent_id === incident.agent_id && a.receipt.plan_hash === incident.plan_hash)
  if (!observer || !inside(Date.parse(incident.created_at), observer.start, observer.end) ||
      state.artifacts.some(f => f.path && canonical(resolve(root, f.path)) === target)) return
  const changes = events.filter(e => e.type === 'verification.changes' && belongs(e, observer))
  const data = changes[0]?.data
  if (changes.length !== 1 || !inside(Date.parse(changes[0]!.at), observer.start, Date.parse(incident.created_at)) ||
      data?.partial !== false || !Array.isArray(data.incidents) ||
      !data.incidents.some(i => i.path === path && i.kind === 'unresolved' && i.reason === incident.reason &&
        JSON.stringify(i.observation) === JSON.stringify(candidate) && !i.affected_ids?.length)) return
  const snapshot = reportVersion(root, path), { bytes, sha256, object_id, birthtimeMs, mtimeMs, ctimeMs } = snapshot
  const claims = (a: Attempt) => a.step.write_paths?.some(p => projectFileScope(root, p) === target)
  const eligible = attempts.filter(a => a.plan.id === observer.plan.id && claims(a) &&
    inside(birthtimeMs, a.start, a.end))
  if (eligible.length !== 1 || !inside(birthtimeMs, observer.start, Date.parse(changes[0]!.at))) return
  const owner = eligible[0]!
  if (owner.ticket.id === observer.ticket.id || owner.run.id === observer.run.id ||
      candidate && (candidate.ticket_id !== owner.ticket.id || candidate.assignment_id !== owner.run.id ||
        candidate.object_id !== object_id)) return
  const acquired = (a: Attempt, at: number) => {
    const locks = events.filter(e => e.type === 'file.write_acquired' && belongs(e, a))
    return locks.length === 1 && inside(Date.parse(locks[0]!.at), a.start, at)
  }
  if (!acquired(owner, birthtimeMs) || !acquired(observer, birthtimeMs)) return
  // A second tool targeting this report, even one that did not return a
  // successful terminal event, makes single-writer attribution ambiguous.
  if (events.some(e => isTool(e) && !belongs(e, owner) &&
      inside(Date.parse(e.at), observer.start, observer.end) &&
      writesPath(e.data.item, root, path, String(e.data.assignment_id)))) return

  const identity = (a: Attempt) => ({ ticket_id: a.ticket.id, assignment_id: a.run.id })
  const receipts = events.filter(e => e.type === 'verification.report_written' && belongs(e, owner) && e.data.path === path)
  let original: Write, from = owner.start, until = owner.end
  if (receipts.length) {
    const event = receipts[0]!, ids = event.data.item_ids
    if (receipts.length !== 1 || !candidate || !Array.isArray(ids) || !ids.length || !ids.every(safeId) ||
        event.data.object_id !== object_id || event.data.bytes !== candidate.bytes || event.data.sha256 !== candidate.sha256 ||
        !inside(Date.parse(event.at), owner.start, owner.end)) return
    let at = event.at
    if (owner.native.runtime === 'codex_app_server') {
      const tool = events.filter(isTool).filter(e => belongs(e, owner))
      const hits = tool.filter(e => e.type === 'native.item/completed' && writesPath(e.data.item, root, path, owner.run.id))
      if (hits.length !== ids.length || new Set(ids).size !== hits.length || !hits.every(e => ids.includes(e.data.item.id))) return
      const pairs = hits.map(e => pairedWrite(tool, owner, e))
      const first = pairs[0], last = pairs.at(-1)
      if (!first || !last || pairs.some(p => !p) || !inside(birthtimeMs, first.from, first.until)) return
      from = last.from
      until = last.until
      at = last.at
    }
    original = { ...identity(owner), item_id: ids.at(-1)!, at, sha256: candidate.sha256, bytes: candidate.bytes }
  } else {
    const saved = observed(path), first = legacyWrite(events, owner, root, path)
    if (!first || !inside(birthtimeMs, first.from, first.until) || saved?.hash !== sha256 || saved.bytes !== bytes) return
    if (candidate && candidate.sha256 !== first.sha256) return
    from = first.from
    until = first.until
    original = { ...identity(owner), item_id: first.item.id, at: first.at, sha256: first.sha256, bytes }
  }
  const writes = [original]
  if (original.sha256 !== sha256) {
    // A later approved revision may have appended to this same report.
    // Verify both tool receipts and the exact, unchanged original prefix.
    const saved = observed(path), plan = repo.cluster!.plans.get(group.plan_id!)!
    const successors = attempts.filter(a => currentEvidence(group, plan.hash, a.receipt) && claims(a) &&
      a.start > observer.end && sameWorkItem(a.plan, a.step.id, owner.ticket, repo.cluster!.plans.get))
    if (successors.length !== 1 || saved?.text === undefined || saved.hash !== sha256 || saved.bytes !== bytes) return
    const next = successors[0]!, append = legacyWrite(events, next, root, path)
    if (!append || append.sha256 !== sha256 || !append.item.command?.toLowerCase().includes(original.sha256) ||
        !acquired(next, append.from)) return
    const content = Buffer.from(saved.text)
    if (content.length !== bytes || hash(content) !== sha256) return
    const lengths = append.item.aggregatedOutput?.match(/\b\d+\b/g)?.map(Number) ?? []
    if (lengths.length > 16 || !lengths.includes(bytes)) return
    const matched = lengths.filter(n => n > 0 && n < bytes && hash(content.subarray(0, n)) === original.sha256)
    if (matched.length !== 1) return
    original.bytes = matched[0]!
    from = append.from
    until = append.until
    writes.push({ ...identity(next), item_id: append.item.id, at: append.at, sha256, bytes })
  }
  if (candidate && candidate.bytes !== original.bytes || !inside(mtimeMs, from, until) || !inside(ctimeMs, from, until)) return
  return { ...identity(owner), plan_hash: owner.receipt.plan_hash, receipt_id: owner.receipt.id,
    object_id, bytes, sha256, observed_identity: snapshot.observed_identity, writes } satisfies Peer
}

/** A report can change after attribution. A read/decision projects a fresh hold;
 * only the review command can replace the old proof with a verified successor. */
export function invalidReportProofs(repo: Repositories, group: TaskGroup, state: TaskDeliveryState) {
  const invalid = new Set<string>()
  if (state.manifest?.completed_at || !state.incidents?.some(i => i.kind === 'parallel' && i.original)) return invalid
  const records = repo.cluster, plan = records && group.plan_id && records.plans.get(group.plan_id)
  const scope = records && group.envelope_id && records.envelopes.get(group.envelope_id)
  if (!plan) return invalid
  const versions = new Map<string, ReturnType<typeof reportVersion>>()
  for (const i of state.incidents) {
    if (i.kind !== 'parallel' || !i.original || !currentEvidence(group, plan.hash, i)) continue
    const proof = i.peer
    try {
      if (scope && proof?.receipt_id && state.receipts?.some(r => r.id === proof.receipt_id &&
          r.ticket_id === proof.ticket_id && r.assignment_id === proof.assignment_id && r.plan_hash === proof.plan_hash)) {
        const current = versions.get(i.path) ?? reportVersion(scope.working_directory, i.path)
        versions.set(i.path, current)
        if (proof.object_id === current.object_id && proof.sha256 === current.sha256 &&
            proof.bytes === current.bytes && proof.observed_identity === current.observed_identity) continue
      }
    } catch { /* A missing path or an unsafe alias also invalidates this proof. */ }
    invalid.add(i.id)
  }
  return invalid
}

/** Derive a copy. Never make a report into an artifact or alter a test verdict. */
export function reconcileVerifierReports(repo: Repositories, group: TaskGroup, state: TaskDeliveryState, requireClean = false): TaskDeliveryState {
  const records = repo.cluster, plan = records && group.plan_id && records.plans.get(group.plan_id)
  const scope = records && group.envelope_id && records.envelopes.get(group.envelope_id)
  if (!records || !scope || !plan || group.deleted_at || scope.plan_hash !== plan.hash || state.manifest ||
      !['running', 'waiting_input', 'verifying'].includes(group.stage)) return state
  const invalid = invalidReportProofs(repo, group, state)
  const pending = state.incidents?.filter(i => invalid.has(i.id) ||
    i.kind === 'unresolved' && i.reason === '未确认来源的新增文件' && currentEvidence(group, plan.hash, i) &&
    !i.affected_ids?.length && i.observation !== null && (!requireClean || i.observation))
  if (!pending?.length) return state
  const root = scope.working_directory
  const attempts = (state.receipts ?? []).flatMap(r => attempt(repo, group, root, r, requireClean) ?? [])
  if (attempts.length < 2) return state
  const events: ClusterEvent[] = []
  for (let seq = 0; ;) {
    const batch = records.events.list(seq, group.id, 200)
    for (const event of batch) {
      if (event.task_group_id !== group.id) continue
      if (['verification.changes', 'verification.report_written', 'file.write_acquired'].includes(event.type) ||
          isTool(event) && ['fileChange', 'commandExecution'].includes(event.data.item?.type)) events.push(event)
    }
    if (batch.length < 200) break
    seq = batch.at(-1)!.seq
  }
  const observed = 'get' in repo && typeof repo.get === 'function'
    ? observedAdditions(repo as Store, group.id, group.owner, root) : () => undefined
  const incidents = state.incidents!.map(i => {
    if (!pending.includes(i)) return i
    try {
      const peer = reviewIncident(repo, group, state, root, events, attempts, { ...i, ...i.original }, observed)
      if (peer && (!i.peer || i.peer.object_id === peer.object_id)) return { ...i, kind: 'parallel' as const, peer,
        original: i.original ?? { kind: 'unresolved' as const, reason: i.reason },
        reason: '已核对并行验收报告的授权、执行实例、写入回执、文件身份和摘要。' }
    } catch { /* Ambiguous, missing, replaced or inaccessible evidence remains unresolved. */ }
    return i
  })
  return { ...state, incidents }
}

/** The caller controls authorization and owns the surrounding transaction. */
export function saveVerifierReportReviews(repo: Repositories, group: TaskGroup, at: string, requireClean = false) {
  const records = repo.cluster!, state = records.deliveries.get(group.id)
  if (!state) return []
  const result = reconcileVerifierReports(repo, group, state, requireClean)
  const changed = result.incidents?.filter((i, index) => i !== state.incidents?.[index]) ?? []
  if (changed.length) {
    records.deliveries.save(group.id, result)
    records.events.add({ task_group_id: group.id, at, version: group.version, type: 'verification.parallel_reviewed',
      data: { automatic: requireClean, reviews: changed.map(i => ({ incident_id: i.id, peer: i.peer })) } })
  }
  return changed
}
