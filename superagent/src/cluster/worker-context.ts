/** Worker-only, assignment-scoped original reads. No database/file capability is exposed to the model. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import type { Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { extendHostEnvelope } from '../executor/adapters/host-envelope.ts'
import { rejectReference } from './verification-scope.ts'
import { ClusterError, independentVerification, isApiRuntime, type PlanStep } from './model.ts'
import { hostRules } from './host-rules.ts'
import { verificationProtocol } from './verification-protocol.ts'
import { TaskMemory } from './memory.ts'
import { TaskDelivery } from './delivery.ts'
import type { DeliveryArtifact, DeliveryOutput } from './delivery-model.ts'
import { digest } from './engine.ts'
import { currentEvidence, currentTicket } from './continuity.ts'
import { workerExecution } from './worker-continuation.ts'
import { executionRecordsReasoner } from './execution-records.ts'

export const WORKER_REPORT_ITEM_LIMIT = 3200
export const WORKER_REPORT_TOTAL_LIMIT = 18000
export const WORKER_ORIGINAL_PAGE_LIMIT = 6000
const ORIGINAL_ROUNDS = 128

/** Formal submission only. Ordinary work has no verification report or empty status checklist. */
export function workerReportInstructions(step: PlanStep, recheck: boolean, supplement: boolean) {
  const verifying = independentVerification(step)
  return hostRules(
    ['worker.record', '按批准分工完成本工作项，不得自行拆分正式工作项、创建正式执行员或改派。按本轮格式提交 state 和 summary，保留实际结果、依据和影响判断的失败、风险或未测范围。ready 仅表示此工作项结束，不代表正式交付已完成。'],
    !verifying && ['worker.production', '制作步骤在原路径继续编辑。delivery.files 列出 output_files 和最终交付文件的项目内相对路径与 name。纯文本成果将保存 summary 快照。'],
    verifying && ['worker.checks', '独立验收不得制作或修改被验收成果。delivery.files 返回空数组，逐项独立检查 delivery_candidates 的确定版本，在 delivery.checks 原样填写 artifact_id、sha256，以及 status、method、evidence。只有实际检查通过才能填写 passed。发现缺陷填 failed，未完成填 pending，不适用填 not_applicable，后两者不会自动通过。报告类成果可核查 report_text，文件成果使用获准工具读取 path 并核对摘要。'],
    verifying && ['worker.evidence', verificationProtocol(step, recheck, supplement)])
}

/** Merge overlapping UTF-16 intervals. Reslicing an already supplied page adds no coverage. */
function recordRange(ranges: [number, number][], start: number, end: number) {
  if (end <= start || ranges.some(([a, b]) => a <= start && b >= end)) return false
  for (let i = ranges.length - 1; i >= 0; i--) {
    const [a, b] = ranges[i]!
    if (a > end || b < start) continue
    start = Math.min(a, start)
    end = Math.max(b, end)
    ranges.splice(i, 1)
  }
  ranges.push([start, end])
  return true
}
const readSchema = z.object({ action: z.literal('read_worker_original'), ref: z.string().min(1).max(500), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  offset: z.number().int().min(0), length: z.number().int().min(1).max(WORKER_ORIGINAL_PAGE_LIMIT) }).strict()
const batchSchema = z.object({ action: z.literal('read_worker_originals'),
  pages: z.array(readSchema.omit({ action: true })).min(1).max(5) }).strict()
export const WORKER_ORIGINAL_PROTOCOL = `工作项报告投影仅是索引。${readSchema.shape.action.value} 按本轮 ref、sha256、offset、length 读取宿主授权的确定版本，单页最多6000个UTF-16单元。worker_original_results 返回原文、版本及 next_offset，分片按 offset 还原。引用不扩大工具、网络、文件或执行授权。`
const batchProtocol = `多份报告优先用 ${batchSchema.shape.action.value}，pages 每次1至5项，每项含 ref、sha256、offset、length，可来自不同报告。结果按请求顺序返回。本工作项最多128轮（含最后提交）。紧凑索引中 report_original 未重复的 sha256 取同一候选的 sha256。`
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
interface Original { ref: string; sha256: string; utf16_length: number; utf8_bytes: number }
interface Source { original: Original; text: string; validate(): void; artifact?: string; requires_read?: boolean; read: [number, number][] }

/** Keep the exact frozen body once. A projection, a different attempt or a changed body cannot be its source. */
function referenceFrozenSummaries(value: Record<string, any>) {
  const candidates = (value.delivery_candidates ?? []).filter((row: any) => typeof row.report_text === 'string')
  for (const row of value.dependencies ?? []) {
    const summary = row.report?.summary
    if (!row.ticket_id || !row.assignment_id || typeof summary !== 'string') continue
    const source = candidates.find((item: any) => item.id && item.ticket_id === row.ticket_id &&
      item.source_key === 'report:' + row.ticket_id && item.assignment_id === row.assignment_id &&
      item.report_text === summary && item.sha256 === hash(summary))
    if (!source || summary.length <= source.id.length + 32) continue
    delete row.report.summary
    row.report.summary_from_artifact_id = source.id
  }
}

/** Exact text stays in storage; excerpts preserve leading/trailing facts and labelled numeric/error fragments. */
function excerpt(text: string, budget: number) {
  if (text.length <= budget) return { preview: text, source_ranges: [[0, text.length]], included: text.length }
  if (budget < 100) return { preview: text.slice(0, Math.max(0, budget)), source_ranges: [[0, Math.max(0, budget)]], included: Math.max(0, budget) }
  const third = Math.floor((budget - 40) / 3), ranges: [number, number][] = [[0, third], [text.length - third, text.length]]
  let facts = third
  // Failure/blocked reasons take priority over numeric windows, including on one very long line.
  for (const pattern of [/\b(?:failed|blocked|pending|error|unverified)\b|失败|受阻|未验证|阻断/gi, /\bnull\b|\d+(?:\.\d+)?\s*(?:MPa|GPa|mm|kg|%|ms|bytes)/gi])
    for (const match of text.matchAll(pattern)) {
      if (facts <= 0) break
      if (ranges.some(([start, end]) => match.index! >= start && match.index! + match[0].length <= end)) continue
      const length = Math.min(facts, 300), start = Math.max(0, match.index! - Math.min(60, Math.floor(length / 4))), end = Math.min(text.length, start + length)
      ranges.push([start, end]); facts -= end - start
    }
  const merged: [number, number][] = []
  for (const range of ranges.sort(([a], [b]) => a - b)) {
    const last = merged.at(-1)
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]); else merged.push(range)
  }
  return { preview: merged.map(([start, end]) => text.slice(start, end)).join('\n[…]\n'), source_ranges: merged,
    included: merged.reduce((sum, [start, end]) => sum + end - start, 0) }
}

/** The dispatcher supplies live authorization; each page rechecks task, attempt, plan and exact source identity. */
export function workerContextReasoner(store: Store, ticketId: string, assignmentId: string, live: () => void, adapter: Reasoner, inputs: DeliveryArtifact[], references: DeliveryArtifact[] = [],
  inspection?: { groupId: string; owner: string; secrets: string[] }): Reasoner {
  if (inspection) adapter = executionRecordsReasoner(store, inspection.groupId, inspection.owner, live, adapter, inspection.secrets, { ticketId, assignmentId })
  // One wrapper per dispatch. Attachment tools re-enter run() and rebuild the authorized sources.
  // Retain only page ranges for the same frozen version, never its body or an authorization decision.
  const receipts = new Map<string, Source['read']>()
  const assigned = new Map(inputs.map(file => [file.id, file]))
  const readable = new Map([...inputs, ...references].map(file => [file.id, file]))
  return { supportsSteering: adapter.supportsSteering, capabilities: adapter.capabilities,
    async run(role, input, schema, signal, configuration, session, observe) {
      session?.assertWork?.()
      if (!configuration) return adapter.run(role, input, schema, signal, configuration, session, observe)
      const value = JSON.parse(input)
      if (isApiRuntime(configuration.agent.runtime)) {
        referenceFrozenSummaries(value)
        return adapter.run(role, JSON.stringify(value), schema, signal, configuration, session, observe)
      }
      const reports = [...value.delivery_candidates ?? [], ...value.reference_artifacts ?? []]
      const sources = new Map<string, Source>(), delivery = new TaskDelivery(store, () => new Date().toISOString())
      const ticket = store.tickets.get(ticketId)!, group = store.cluster.groups.get(ticket.cluster!.taskGroupId)!
      const plan = store.cluster.plans.get(group.plan_id!)!, step = ticket.cluster!.supplement?.step ?? plan.steps.find(item => item.id === ticket.cluster!.stepId)!
      const identity = { owner: group.owner, plan: plan.hash, grant: group.grant_id, envelope: group.envelope_id }
      function authorize() {
        signal.throwIfAborted(); live()
        const current = store.cluster.groups.get(group.id), attempt = store.tickets.get(ticketId)
        const active = current?.plan_id && store.cluster.plans.get(current.plan_id)
        if (!current || !active || current.deleted_at || current.owner !== identity.owner || !currentTicket(current, active.hash, attempt)
          || attempt.ended || attempt.assignments.at(-1)?.id !== assignmentId)
          throw new Error('工作项原文读取授权或版本已失效。')
        if (current.grant_id === identity.grant && current.envelope_id === identity.envelope && active.hash === identity.plan) return
        // live() has already rechecked the current and original grants. A retained attempt
        // can finish reading its frozen inputs only if the visibility boundary is unchanged.
        const execution = attempt.assignments.at(-1)?.native?.execution
        const envelope = current.envelope_id && store.cluster.envelopes.get(current.envelope_id)
        const updated = active.steps.find(row => row.id === step.id)
        if (!execution || !envelope || !updated || !current.continuity?.[ticketId] ||
          workerExecution(current, envelope, updated).visibility !== execution.visibility)
          throw new Error('工作项原文读取授权或版本已失效。')
      }
      authorize()
      function register(kind: string, id: string, text: string, validate: () => void, artifact?: DeliveryArtifact): Original {
        authorize(); validate()
        const sha256 = hash(text), ref = `${kind}:${id}:${sha256}`
        const original = { ref, sha256, utf16_length: text.length, utf8_bytes: Buffer.byteLength(text) }
        const version = artifact && digest([group.id, identity, artifact.assignment_id, artifact.revision, ref])
        const read: Source['read'] = version && receipts.get(version) || []
        if (version) receipts.set(version, read)
        sources.set(ref, { original, text, validate, artifact: artifact?.id, read }); return original
      }
      const seen = new Map<string, Original>(), dependencySources = new Map<object, Original>()
      for (const dependency of value.dependencies ?? []) if (dependency.report !== undefined && dependency.ticket_id && dependency.assignment_id) {
        const text = JSON.stringify(dependency.report), original = register('dependency', `${dependency.ticket_id}@${dependency.assignment_id}`, text, () => {
          const source = store.tickets.get(dependency.ticket_id)
          const current = store.cluster.groups.get(group.id)
          const frozen = current?.pending_inputs?.includes(ticket.id) && current.continuity?.[ticket.id] &&
            ticket.assignments.at(-1)?.input_reports?.some(item =>
            item.ticket_id === dependency.ticket_id && item.assignment_id === dependency.assignment_id)
          const report = source?.assignments.find(a => a.id === dependency.assignment_id)?.report
          if (!source?.cluster || source.cluster.taskGroupId !== group.id || !step.depends_on.includes(source.cluster.stepId)
            || !frozen && (!current?.ticket_ids.includes(source.id)
              || source.assignments.at(-1)?.id !== dependency.assignment_id) || JSON.stringify(report) !== text)
            throw new Error('工作项依赖报告版本已变化。')
        })
        seen.set(hash(text), original)
        dependencySources.set(dependency, original)
      }
      const history = value.verification_history ?? []
      for (const row of history) {
        const text = JSON.stringify(row.report)
        const original = register('verification', row.assignment_id, text, () => {
          const receipt = delivery.state(group.id).receipts?.find(r => r.assignment_id === row.assignment_id && r.ticket_id === row.ticket_id)
          const current = store.cluster.groups.get(group.id)
          const currentPlan = current?.plan_id && store.cluster.plans.get(current.plan_id)
          if (!receipt?.archive || receipt.review_reason || !current || !currentPlan || !currentEvidence(current, currentPlan.hash, receipt) ||
              receipt.archive.sha256 !== row.verification_report.sha256 ||
              !receipt.raw_report || JSON.stringify({ summary: receipt.raw_report.summary }) !== text)
            throw new Error('关联验收报告已变化。')
        })
        dependencySources.set(row, original)
        seen.set(hash(text), original)
      }
      const reportRows = [...value.dependencies ?? [], ...history]
      let remaining = WORKER_REPORT_TOTAL_LIMIT
      const memoryReports = (value.memory?.recent ?? []).filter((row: any) => ['worker.report', 'handoff', 'file.handoff'].includes(row.kind))
      const rawReports: string[] = [
        ...reportRows.filter(row => row.report !== undefined).map(row => JSON.stringify(row.report)),
        ...reports.filter((row: any) => typeof row.report_text === 'string').map((row: any) => JSON.stringify(row.report_text)),
        ...memoryReports.map((row: any) => JSON.stringify(row.content)),
      ]
      const projectAll = rawReports.reduce((sum, text) => sum + text.length, 0) > WORKER_REPORT_TOTAL_LIMIT
      const reference = (original: Original) => JSON.stringify({ representation: 'worker_report_reference_v1', original })
      // Reserve exact encoded reference/retained-body costs before sharing space among excerpts.
      const duplicates = memoryReports.filter((row: any) => seen.has(hash(String(row.content))))
      const retainedCost = rawReports.slice(0, rawReports.length - memoryReports.length)
        .filter(text => !projectAll && text.length <= WORKER_REPORT_ITEM_LIMIT).reduce((sum, text) => sum + text.length, 0)
        + memoryReports.reduce((sum: number, row: any) => {
          const duplicate = seen.get(hash(String(row.content))), encoded = JSON.stringify(row.content)
          return sum + (duplicate ? JSON.stringify(reference(duplicate)).length : !projectAll && encoded.length <= WORKER_REPORT_ITEM_LIMIT ? encoded.length : 0)
        }, 0)
      const projectionCount = Math.max(1, rawReports.filter(text => projectAll || text.length > WORKER_REPORT_ITEM_LIMIT).length
        - duplicates.filter((row: any) => projectAll || JSON.stringify(row.content).length > WORKER_REPORT_ITEM_LIMIT).length)
      const fairBudget = Math.floor(Math.max(0, WORKER_REPORT_TOTAL_LIMIT - retainedCost) / projectionCount)
      // A 50-step plan may join 49 reports, 49 frozen texts and several memory fragments.
      // When full projection headers alone would exhaust the budget, send indexed originals.
      // The alias is scoped to this invocation. It never replaces the full SHA-256 or live authorization.
      const compact = retainedCost > WORKER_REPORT_TOTAL_LIMIT ||
        (projectAll || rawReports.some(text => text.length > WORKER_REPORT_ITEM_LIMIT)) && fairBudget < 580
      function index(original: Original) {
        const ref = hash(original.ref).slice(0, 24), source = sources.get(original.ref)!
        if (sources.has(ref) && sources.get(ref) !== source) throw new Error('工作项原文索引冲突，未发送。')
        sources.set(ref, source)
        return { ref, sha256: original.sha256 }
      }
      const project = (text: string, original: Original, encoded = false) => {
        const budget = Math.max(0, Math.min(WORKER_REPORT_ITEM_LIMIT, fairBudget, remaining) - 80)
        // The budget covers serialized projection metadata as well as its excerpt.
        let result = { preview: '', source_ranges: [] as number[][], original, omitted_utf16: text.length, representation: 'worker_report_projection_v1' }
        const overhead = JSON.stringify(result).length
        if (overhead + 10 > budget) throw new Error('工作项报告索引超过18000个UTF-16单元的总区预算，请分批交接原文；未发送不完整背景。')
        let available = Math.max(0, budget - overhead - 100)
        do {
          const clipped = excerpt(text, available)
          result = { ...result, preview: clipped.preview, source_ranges: clipped.source_ranges, omitted_utf16: text.length - clipped.included }
          available = Math.max(0, available - 100)
        } while ((encoded ? JSON.stringify(JSON.stringify(result)).length : JSON.stringify(result).length) > budget && result.preview.length)
        remaining -= encoded ? JSON.stringify(JSON.stringify(result)).length : JSON.stringify(result).length
        return result
      }
      for (const dependency of reportRows) if (dependency.report !== undefined && dependency.ticket_id && dependency.assignment_id) {
        const text = JSON.stringify(dependency.report), original = dependencySources.get(dependency)!
        if (compact) {
          dependency.report = { state: dependency.report.state, at: dependency.report.at, original: index(original) }
        } else if (projectAll || text.length > WORKER_REPORT_ITEM_LIMIT) {
          const projected = project(text, original)
          dependency.report = { state: dependency.report.state, at: dependency.report.at, ...projected }
          remaining -= JSON.stringify(dependency.report).length - JSON.stringify(projected).length
        } else remaining -= text.length
      }
      for (const candidate of reports) if (typeof candidate.report_text === 'string') {
        const text = candidate.report_text, original = register(assigned.has(candidate.id) ? 'candidate' : 'reference', candidate.id, text, () => {
          const current = delivery.state(group.id).artifacts.find(item => item.id === candidate.id)
          if (!current || readable.get(candidate.id)?.sha256 !== current.sha256 || current.assignment_id !== candidate.assignment_id || current.sha256 !== candidate.sha256 || current.revision !== candidate.revision || hash(text) !== current.sha256
            || Buffer.from(delivery.file(group.id, candidate.id, identity.owner).data, 'base64').toString('utf8') !== text)
            throw new Error('工作项冻结候选版本已变化或不匹配。')
        }, candidate)
        if (compact) {
          delete candidate.report_text
          candidate.report_original = { ...index(original), utf16_length: original.utf16_length }
          sources.get(original.ref)!.requires_read = true
        } else if (projectAll || JSON.stringify(text).length > WORKER_REPORT_ITEM_LIMIT) {
          const projected = project(text, original)
          const { original: _reference, ...body } = projected
          delete candidate.report_text; candidate.report_original = original; candidate.report_projection = body
          remaining -= JSON.stringify({ report_original: original, report_projection: body }).length - JSON.stringify(projected).length
          sources.get(original.ref)!.requires_read = true
        } else remaining -= JSON.stringify(text).length
      }
      for (const entry of value.memory?.recent ?? []) {
        if (!['plan', 'worker.report', 'handoff', 'file.handoff'].includes(entry.kind)) continue
        const text = String(entry.content), snapshot = digest(entry)
        const original = register('memory', String(entry.seq), text, () => {
          const current = new TaskMemory(store).entry(group.id, entry.seq, identity.owner, ticketId)
          if (digest(current) !== snapshot) throw new Error('工作项记忆原文版本已变化。')
        })
        if (entry.kind === 'plan') {
          let planIdentity: unknown = { saved_fragment: true }
          try {
            const source = JSON.parse(text), current = value.plan_projection
            const same = current?.id === plan.id && current.hash === plan.hash && current.revision === plan.revision
              && source.id === plan.id && source.hash === plan.hash && source.revision === plan.revision && digest(source.steps) === digest(plan.steps)
            planIdentity = { id: source.id, revision: source.revision, hash: source.hash,
              ...same ? {} : { steps: source.steps?.filter((item: { id: string }) => item.id === step.id || step.depends_on.includes(item.id)) } }
          } catch { /* Split historical originals remain independently readable. */ }
          entry.content = JSON.stringify({ representation: 'worker_plan_projection_v1', plan: planIdentity, original })
        } else if (compact) {
          entry.content = JSON.stringify({ original: index(original) })
        } else if (projectAll || JSON.stringify(text).length > WORKER_REPORT_ITEM_LIMIT || seen.has(hash(text))) {
          const duplicate = seen.get(hash(text))
          entry.content = duplicate ? reference(duplicate) : JSON.stringify(project(text, original, true))
          if (duplicate) remaining -= JSON.stringify(entry.content).length
        } else remaining -= JSON.stringify(entry.content).length
      }
      referenceFrozenSummaries(value)
      const reportZone = (): string[] => [
        ...reportRows.filter(row => row.report !== undefined).map(row => JSON.stringify(row.report)),
        ...reports.filter((row: any) => row.report_original || typeof row.report_text === 'string').map((row: any) => row.report_original
          ? JSON.stringify({ report_original: row.report_original, report_projection: row.report_projection }) : JSON.stringify(row.report_text)),
        ...memoryReports.map((row: any) => JSON.stringify(row.content)),
      ]
      const overBudget = (zone: string[]) => zone.some(text => text.length > WORKER_REPORT_ITEM_LIMIT)
        || zone.reduce((sum, text) => sum + text.length, 0) > WORKER_REPORT_TOTAL_LIMIT
      if (compact && overBudget(reportZone())) {
        // Explicit reuse may add up to 100 texts. Only remove hashes also present on the same version row.
        for (const row of reports) {
          if (row.report_original && row.report_original.sha256 === row.sha256) delete row.report_original.sha256
        }
      }
      if (overBudget(reportZone()))
        throw new Error('工作项报告投影和引用超过序列化预算，请分批交接原文；未发送不完整背景。')
      if (!sources.size && !assigned.size) return adapter.run(role, JSON.stringify(value), schema, signal, configuration, session, observe)
      const batch = compact || reports.filter((row: any) => row.report_original).length > 1
      const envelope = extendHostEnvelope(schema, [z.toJSONSchema(readSchema), ...(batch ? [z.toJSONSchema(batchSchema)] : [])]), results: unknown[] = []
      // AGY pins context_protocol into immutable process rules. Original reads belong
      // to this work turn's schema only. A peer answer on this session has neither
      // the read action nor its instructions, and must retain the same static rules.
      const originalProtocol = hostRules(['original.read', WORKER_ORIGINAL_PROTOCOL], batch && ['original.batch', batchProtocol],
        independentVerification(step) && ['original.verify', '冻结文本候选必须完整读取后才能填 passed，读不到则填 pending。'])
      const agy = configuration.agent.runtime === 'antigravity_cli'
      // The existing instruction field is resent after a rebind and deduplicated
      // only after confirmed delivery on subsequent pages in this same session.
      const instruction = value.instruction
      if (agy) value.instruction = hostRules(['worker', instruction], ['original', originalProtocol])
      const config = agy ? configuration : { ...configuration,
        context_protocol: hostRules(['worker', configuration.context_protocol], ['original', originalProtocol]) }
      for (let round = 0; round < ORIGINAL_ROUNDS; round++) {
        authorize()
        if (round) session?.assertWork?.()
        const remaining = ORIGINAL_ROUNDS - round
        if (remaining === 1 && agy) value.instruction = instruction
        const result = await adapter.run(role, JSON.stringify({ ...value, worker_original_results: results,
          worker_original_rounds_remaining: remaining }), remaining > 1 ? envelope.schema : schema, signal,
          remaining > 1 ? config : configuration, session, observe)
        authorize()
        const output = envelope.value(result.output), action = readSchema.safeParse(output)
        const pages = action.success ? [action.data] : batch ? batchSchema.safeParse(output).data?.pages : undefined
        if (!pages) {
          if (output && typeof output === 'object' && ['read_worker_original', 'read_worker_originals'].includes((output as any).action))
            throw new Error('工作项原文分页请求无效或超过预算。')
          const report = output as { state?: string; delivery?: DeliveryOutput } | undefined
          const submission = report?.delivery
          const partial = report?.state === 'blocked' || report?.state === 'failed'
          const passed = new Set<string>()
          for (const check of submission?.checks ?? []) {
            rejectReference(step, check.artifact_id)
            const allowed = assigned.get(check.artifact_id)
            // Keep a mismatched digest for diagnosis only when the target is assigned.
            // captureReview quarantines the row and any scenario that cites this input.
            if (!allowed || !partial && allowed.sha256 !== check.sha256)
              throw new ClusterError(409, allowed ? 'verification_version_conflict' : 'verification_scope', '工作项验收引用没有当前计划的交接授权或版本不匹配。')
            if (check.status === 'passed' && allowed.sha256 === check.sha256) passed.add(check.artifact_id)
          }
          for (const scenario of submission?.scenarios ?? []) for (const id of scenario.artifact_ids) {
            rejectReference(step, id)
            if (!assigned.has(id)) throw new ClusterError(409, 'verification_scope', '工作项场景没有当前计划的交接授权。')
            if (scenario.status === 'passed') passed.add(id)
          }
          for (const id of passed) {
            const source = [...sources.values()].find(source => source.artifact === id)
            if (!source) continue
            source.validate()
            if (assigned.get(id)?.sha256 !== source.original.sha256) throw new Error('工作项验收未对应冻结原文版本。')
            // Only compressed candidates require host page receipts; short originals were supplied verbatim.
            if (!source.requires_read) continue
            if (!source.read.some(([start, end]) => !start && end === source.text.length))
              throw new Error('工作项冻结候选原文尚未完整读取，不能仅凭摘要验收通过；应标记 pending。')
          }
          return { ...result, output: envelope.finish(result.output) }
        }
        if (remaining === 1) break
        let advanced = false
        for (const request of pages) {
          const source = sources.get(request.ref)
          if (!source || source.original.sha256 !== request.sha256 || request.offset > source.text.length) throw new Error('工作项原文引用越权、失效或版本不匹配。')
          source.validate(); authorize()
          const end = Math.min(source.text.length, request.offset + request.length), text = source.text.slice(request.offset, end)
          if (!recordRange(source.read, request.offset, end)) continue
          advanced = true
          results.push({ request, result: { ...source.original, ref: request.ref, offset: request.offset, text, next_offset: end < source.text.length ? end : null } })
        }
        if (!advanced) throw new Error('重复请求没有新增原文，已停止调用。请从未读位置继续或分批验收。')
      }
      throw new Error('工作项原文读取达到128轮预算，请分批验收；未声明验收通过。')
    } }
}
