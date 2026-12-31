/** Validate untrusted HTTP/model input before it can become a plan or an authorization scope. */
import { z } from 'zod'
import { independentVerification, MAX_PLAN_WORKERS } from './model.ts'
import { resourceKey } from './resource-key.ts'
import { RUNTIME_IDS, type PlanningJob, type RuntimeId } from './model.ts'
import { projectDirectory } from './paths.ts'
import { AttachmentIds } from './attachments.ts'
import { PermissionModeSchema } from './workflow-permissions.ts'
import { VisualBlocksSchema } from './visual-model.ts'
import { normalizeFilePath } from './file-storage.ts'
import { normalizeWorkspaceInputs } from './workspace-inputs.ts'
import { planIssue } from './plan-correction.ts'

export const RuntimeIdSchema = z.union([z.enum(RUNTIME_IDS), z.templateLiteral(['local_api_', z.uuid()])])

const text = (max: number) => z.string().trim().min(1).max(max)
const version = z.number().int().positive()
export const AgentRoleSchema = text(120).regex(/^[^\x00-\x1f\x7f]+$/, '角色不能包含换行或控制字符')
export const CreateTaskSchema = z.object({ title: text(160), goal: text(16000), project_id: text(100).optional(), permission_mode: PermissionModeSchema.optional() }).strict()
export const GoalSchema = z.object({ goal: text(16000), mode: z.enum(['agent', 'plan']).optional(), project_id: text(100).optional(), attachment_ids: AttachmentIds.optional(), permission_mode: PermissionModeSchema.optional(), network_access: z.boolean().optional() }).strict()
  .refine(value => value.mode !== 'plan' || !!value.project_id, { message: '正式计划需要选择所属项目；普通对话可直接发送。', path: ['project_id'] })
export const AssignProjectSchema = z.object({ expected_version: version, project_id: text(100) }).strict()
export const HistoryReferenceSchema = z.object({ text: text(2000), source_task_id: text(100), source_ids: z.array(z.number().int().positive()).min(1).max(6) }).strict()
export const ChatOutputSchema = z.object({ title: text(160), reply: text(32000), blocks: VisualBlocksSchema }).strict()
// Native CLI transports already enforce a 32 MiB protocol guard. Keep their ordinary replies
// free of a separate character cap in both the model schema and host-side validation.
const NativeChatOutputSchema = ChatOutputSchema.extend({ reply: z.string().min(1).refine(text => !!text.trim()) })
export function chatOutputSchema(runtime: RuntimeId, kind: PlanningJob['kind'] = 'chat') {
  return kind === 'chat' && (runtime === 'codex_app_server' || runtime === 'antigravity_cli' || runtime === 'claude_cli')
    ? NativeChatOutputSchema : ChatOutputSchema
}
export const RequestPlanSchema = z.object({ expected_version: version, feedback: z.string().trim().max(16000), attachment_ids: AttachmentIds.optional(),
  workspace_choice: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  intent: z.enum(['diagnose', 'retry']).optional() }).strict()
  .refine(value => !value.workspace_choice || !!value.feedback && !value.intent, { message: '请填写本次冲突的处理意见。', path: ['feedback'] })
  .refine(value => value.intent !== 'diagnose' || !!value.feedback, { message: '请填写需要总控解释的问题。', path: ['feedback'] })
const planConstraint = (message: string, fact = message) => ({ message, ...planIssue([{ message: fact }]) })
export const workspaceInputs = z.array(z.string().min(1).max(2048)).min(1).refine(paths => {
  try { normalizeWorkspaceInputs(paths); return true } catch { return false }
}, planConstraint('补充工作树输入须列出项目内可用的相对文件或目录路径。'))
  .describe('并发 Git 工作树需额外纳入的未跟踪文件或源码目录，按项目相对路径逐项列出。已跟踪文件自动检出，勿用点号代表未跟踪内容。串行直接执行不需要此字段。').optional()
/** The master proposes settings; only owner approval may turn them into an execution grant. */
export const ExecutionProposalSchema = z.object({ runtime: z.literal('agent_profiles'),
  workspace_mode: z.literal('isolated').optional(),
  workspace_inputs: workspaceInputs,
  working_directory: text(1024).refine(projectDirectory, planConstraint('请选择具体项目绝对路径', '工作目录必须是具体项目的绝对路径')),
  tools: z.array(z.enum(['native', 'native-read-only'])).length(1), network_access: z.boolean().default(true),
  external_data: text(2000), max_workers: z.number().int().min(1).max(MAX_PLAN_WORKERS),
}).strict()
const business = z.object({
  goal: text(16000), constraints: z.array(text(2000)).max(64), deliverables: z.array(text(2000)).min(1).max(64), approach: text(8000),
})
// Normalize only for comparisons. Reject invalid declarations below and preserve the reviewed spelling in storage.
function fileKey(path: string): string {
  try { return path === '.' ? path : normalizeFilePath(path).toLowerCase() }
  catch { return '' }
}
const containsPath = (parent: string, file: string) => parent === '.' || file === parent || file.startsWith(parent + '/')
const acceptanceId = text(64).regex(/^[a-zA-Z0-9_.-]+$/)
const acceptanceItem = z.object({
  id: acceptanceId, outcome: text(2000), required_environment: z.enum(['real', 'device']).optional(),
  defer: z.object({ condition: text(1000), owner: text(100), due_step: text(64) }).strict().optional(),
}).strict()
// Empty lists from structured output must not change an existing step or its approval fingerprint.
function normalizeRelease<T extends { release_after_verification?: string[] }>(steps: T[]) {
  for (const step of steps) if (!step.release_after_verification?.length) delete step.release_after_verification
  return steps
}
// Zod refinements alone are invisible to structured generation. Keep the wire and host
// patterns identical, including Unicode aliases and the full port range (1..65535).
const exclusiveResource = text(100).toLowerCase().refine(key => resourceKey.test(key),
  planConstraint('独占资源须用 db:别名、device:别名或 port:端口号，不可包含连接凭据'))
  .meta({ pattern: resourceKey.source, description: 'db:course、device:android-emulator、port:8080（1–65535）' })
const planFields = z.object({ expected_version: version, ...business.partial().shape, steps: z.array(z.object({
  phase: text(120).optional(), id: text(64).regex(/^[a-zA-Z0-9_-]+$/), role: AgentRoleSchema, agent_id: text(100).optional(), title: text(300), acceptance: text(4000),
  exclusive_resources: z.array(exclusiveResource).max(24).optional(),
  depends_on: z.array(text(64)).max(50),
  acceptance_items: z.array(acceptanceItem).max(100).optional(),
  requires_acceptance: z.array(acceptanceId).max(100).optional(),
  release_after_verification: z.array(text(64)).max(50).optional(),
  references: z.array(HistoryReferenceSchema).max(6).optional(),
  reuse_artifact_ids: z.array(text(100)).max(100).refine(ids => new Set(ids).size === ids.length, planConstraint('复用成果编号不能重复')).optional(),
  reference_artifact_ids: z.array(text(100)).max(100).refine(ids => new Set(ids).size === ids.length, planConstraint('历史参考编号不能重复')).optional(),
  input_files: z.array(z.object({ path: text(1024), from_step: text(64) }).strict()).max(24).optional(),
  output_files: z.array(text(1024)).max(24).optional(),
  write_paths: z.array(text(1024)).max(64).optional(),
}).strict()).min(1).max(50).overwrite(normalizeRelease), execution: ExecutionProposalSchema.optional() }).strict()

// All three plan shapes validate their own fields. Check cross-step rules once per parse.
function validateSteps({ steps, execution }: Pick<z.infer<typeof planFields>, 'steps' | 'execution'>, ctx: z.RefinementCtx) {
  // Already rejected by the array limits. Do not traverse an unbounded graph or file cross-product.
  if (steps.length > 50 || steps.some(s => s.depends_on.length > 50 || (s.output_files?.length ?? 0) > 24 ||
    (s.input_files?.length ?? 0) > 24 || (s.write_paths?.length ?? 0) > 64)) return
  const byId = new Map(steps.map(step => [step.id, step]))
  const indices = new Map(steps.map((step, index) => [step.id, index]))
  const duplicates = new Set(steps.filter((step, i) => indices.get(step.id) !== i).map(step => step.id))
  const validIds = steps.map(({ id }) => !duplicates.has(id) && stepId.safeParse(id).success ? id : undefined)
  const label = (id: string) => {
    const index = indices.get(id)
    if (index === undefined) return stepId.safeParse(id).success ? id : '无效编号'
    return validIds[index] ?? (duplicates.has(id) ? '重复编号的步骤' : '第 ' + (index + 1) + ' 步')
  }
  // Keep the public field path and user-facing explanation separate from the model's evidence.
  const report = (path: (string | number)[], message: string, fact = message) => {
    const index = path[1]
    ctx.addIssue({ code: 'custom', message, path, ...planIssue([{ message: fact,
      stepId: typeof index === 'number' ? validIds[index] : undefined }]) })
  }
  for (const id of duplicates) {
    const positions = steps.flatMap((step, i) => step.id === id ? [i + 1] : [])
    report(['steps'], '步骤编号不能重复', '第 ' + positions.join('、') + ' 步的 id 相同，步骤编号必须唯一')
  }
  const visiting: string[] = [], visited = new Set<string>()
  const visit = (id: string) => {
    if (visited.has(id)) return
    visiting.push(id)
    const index = indices.get(id)!
    for (const [i, dependency] of steps[index]!.depends_on.entries()) {
      const path = ['steps', index, 'depends_on', i]
      if (!byId.has(dependency) || duplicates.has(dependency)) continue
      if (visiting.includes(dependency)) {
        const cycle = [...visiting.slice(visiting.indexOf(dependency)), dependency]
        const chain = cycle.map(label).join(' → ')
        report(path, '依赖不能包含循环', '循环依赖 ' + (chain.length <= 130 ? chain : cycle.map(s => indices.get(s)! + 1).join('→')))
      } else visit(dependency)
    }
    visiting.pop()
    visited.add(id)
  }
  for (const [index, step] of steps.entries()) {
    for (const [i, dependency] of step.depends_on.entries()) if (!byId.has(dependency))
      report(['steps', index, 'depends_on', i], '依赖必须存在', '引用的步骤 ' + label(dependency) + ' 不存在')
    if (!duplicates.has(step.id)) visit(step.id)
  }
  const declared = steps.map(step => step.output_files?.map(fileKey))
  const products = declared.flatMap((files, index) => (files ?? []).map((file, j) =>
    ({ file, index, input: false, field: 'output_files[' + j + ']' })))
  const owners = new Set(steps.map(step => step.agent_id ?? step.role))
  const itemSources = new Map<string, string>()
  const releaseTargets = new Set<string>()
  for (const [index, step] of steps.entries()) {
    for (const [i, id] of (step.release_after_verification ?? []).entries()) {
      const target = byId.get(id)
      if (!independentVerification(step) || !target || target.role === 'verifier' || !step.depends_on.includes(id) || releaseTargets.has(id))
        report(['steps', index, 'release_after_verification', i], '只有独立验收步骤可指定释放直接依赖的非验证工作项，各目标在计划内只能声明一次')
      releaseTargets.add(id)
    }
    if (step.reference_artifact_ids?.some(id => step.reuse_artifact_ids?.includes(id)))
      report(['steps', index, 'reference_artifact_ids'], '同一步骤不能将同一成果同时列为历史参考和交付复用')
    const items = step.acceptance_items ?? []
    const path = ['steps', index, 'acceptance_items']
    if (items.length && !independentVerification(step))
      report(path, '只有独立验收步骤可声明验收场景')
    if (items.length && items.every(item => item.defer))
      report(path, '每组验收场景至少保留一个必要项')
    for (const [i, item] of items.entries()) {
      const earlier = itemSources.get(item.id)
      if (earlier) report([...path, i, 'id'], '验收场景编号须在整个计划内唯一', '场景编号已在步骤 ' + label(earlier) + ' 中声明')
      itemSources.set(item.id, step.id)
    }
  }
  // All upstream references use the same transitive dependency graph, even for out-of-order steps.
  const upstream = new Map<string, Set<string>>()
  const dependsOn = (id: string, source: string) => {
    if (!upstream.has(id)) {
      const seen = new Set<string>()
      const collect = (current: string) => {
        for (const prior of byId.get(current)?.depends_on ?? []) {
          if (seen.has(prior)) continue
          seen.add(prior)
          collect(prior)
        }
      }
      collect(id)
      upstream.set(id, seen)
    }
    return id !== source && upstream.get(id)!.has(source)
  }
  for (const [index, step] of steps.entries()) {
    if (new Set(step.depends_on).size !== step.depends_on.length)
      report(['steps', index, 'depends_on'], '依赖编号不能重复')
    for (const [i, { defer }] of (step.acceptance_items ?? []).entries()) {
      if (!defer) continue
      const path = ['steps', index, 'acceptance_items', i, 'defer']
      if (!owners.has(defer.owner)) report([...path, 'owner'], '补验负责人须为本计划成员')
      if (defer.due_step !== step.id && !dependsOn(defer.due_step, step.id))
        report([...path, 'due_step'], '补验节点须为当前验收步骤或其下游步骤')
    }
    const required = step.requires_acceptance ?? []
    for (const [i, id] of required.entries()) {
      const source = itemSources.get(id)
      const path = ['steps', index, 'requires_acceptance', i]
      if (required.indexOf(id) !== i) report(path, '所需验收场景不能重复', '与本步 requires_acceptance[' + required.indexOf(id) + '] 重复')
      if (!source || !dependsOn(step.id, source)) report(path, '所需验收场景必须来自上游步骤',
        source ? '场景来源 ' + label(source) + ' 不在本步上游' : '计划中未声明该验收场景')
    }
    for (const [i, path] of (step.output_files ?? []).entries()) {
      try { normalizeFilePath(path) }
      catch { report(['steps', index, 'output_files', i], '文件声明必须使用项目内安全相对路径') }
    }
    for (const [i, path] of (step.write_paths ?? []).entries()) {
      try { if (path !== '.') normalizeFilePath(path) }
      catch { report(['steps', index, 'write_paths', i], '写入声明必须使用项目内安全相对路径') }
    }
    const writes = step.write_paths?.map(fileKey)
    const verifying = independentVerification(step)
    if (execution?.tools.includes('native-read-only') && (writes?.length || step.output_files?.length))
      report(['steps', index, 'write_paths'], '只读工具与文件写入或输出声明冲突，请核对交付目标与授权范围',
        'execution.tools 为只读，声明写入 ' + (writes?.length ?? 0) + ' 项，output_files 有 ' + (step.output_files?.length ?? 0) + ' 项')
    if (verifying && step.output_files?.length)
      report(['steps', index, 'output_files'], '独立验收步骤的 output_files 必须为空，验收报告不能作为被验收成果提交。宿主归档报告时无需填写 write_paths。',
        '有 ' + step.output_files.length + ' 项，独立验收步骤要求该列表为空')
    if (verifying && writes?.length) {
      // Retain indexed references, never the file names. Bound evidence even for broadly overlapping directories.
      const facts: { field: string; message: string; stepId?: string }[] = []
      let protectedWrite = false, count = 0
      const conflict = (i: number, message: string) => {
        if (++count <= 12) facts.push({ field: 'write_paths[' + i + ']', message, stepId: validIds[index] })
      }
      const inputs = (step.input_files ?? []).map((input, i) => ({ file: fileKey(input.path), index, input: true, field: 'input_files[' + i + ']' }))
      const targets = [...products, ...inputs]
      for (const [i, write] of writes.entries()) {
        if (!write) continue
        if (write === '.') { conflict(i, '声明整个项目目录，独立验收不允许该范围'); continue }
        for (const target of targets) {
          const { file, field } = target
          if (!file || file === '.' || !(containsPath(write, file) || containsPath(file, write))) continue
          if (target.index !== index || target.input) protectedWrite = true
          if (count >= 12) { count++; continue }
          const position = '第 ' + (target.index + 1) + ' 步'
          const id = validIds[target.index]
          const other = target.index === index ? '本步 ' + field : id ? id + '.' + field + '（' + position + '）' : position + '.' + field
          conflict(i, file === write ? '与' + other + ' 指向同一路径'
            : containsPath(write, file) ? '覆盖 ' + other : '位于 ' + other + ' 范围内')
        }
      }
      if (facts.length) {
        const message = protectedWrite ? '独立验证角色不能声明写入被验收成果'
          : writes.includes('.') ? '独立验收不能声明写入整个项目目录'
            : '独立验收的写入范围与本步骤声明的输出重叠'
        ctx.addIssue({ code: 'custom', message, path: ['steps', index, 'write_paths'], ...planIssue(facts, count - facts.length) })
      }
    }
    if (writes) for (const [i, file] of (declared[index] ?? []).entries()) {
      if (!writes.some(write => containsPath(write, file)))
        report(['steps', index, 'output_files', i], '交付文件必须位于本步骤声明的写入范围内', '不在本步 write_paths 声明的范围内')
    }
    for (const [i, file] of (step.input_files ?? []).entries()) {
      const path = ['steps', index, 'input_files', i]
      try { normalizeFilePath(file.path) }
      catch { report([...path, 'path'], '文件声明必须使用项目内安全相对路径') }
      if (duplicates.has(file.from_step) || duplicates.has(step.id)) continue
      if (!byId.has(file.from_step) || !dependsOn(step.id, file.from_step))
        report([...path, 'from_step'], '输入文件来源必须是依赖中的上游步骤', '来源 ' + label(file.from_step) + ' 不在本步上游')
      const source = indices.get(file.from_step)
      const outputs = source === undefined ? undefined : declared[source]
      // Two-stage manual plans may name a file before its producer has declared outputs. Delivery still requires actual registration.
      if (execution && outputs && !outputs.includes(fileKey(file.path)))
        report(path, '上游步骤未声明交付该输入文件', '来源 ' + label(file.from_step) + ' 的 output_files 未声明该文件')
    }
  }
}
export const PlanSchema = planFields.superRefine(validateSteps)
const stepId = PlanSchema.shape.steps.element.shape.id
const ids = z.array(stepId).max(50)
const revisionAction = z.object({
  step_id: stepId, action: z.enum(['keep', 'modify', 'reverify']),
  session: z.enum(['new', 'resume', 'prefer_resume']).optional(), reason: text(1000).optional(),
}).strict()
export const RevisionRequestSchema = z.object({
  base_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/), reason: text(4000),
  actions: z.array(revisionAction).max(50).optional(),
  links: z.array(z.object({ from: ids.min(1), to: ids }).strict()).max(50),
  remove_acceptance_ids: z.array(acceptanceId).max(5000).optional(),
}).strict()
/** Model-facing delta. The host owns the baseline and validates the complete DAG after merging. */
export const RevisionOutputSchema = z.object({
  revision_request: RevisionRequestSchema.omit({ base_hash: true }).partial({ links: true }), ...business.partial().shape,
  steps: z.array(PlanSchema.shape.steps.element.partial().required({ id: true })).max(50),
  execution: ExecutionProposalSchema.extend({ network_access: z.boolean() }).partial().optional(),
  title: text(160).optional(),
}).strict()
/** Legacy callers may supply a hash or visual blocks. Never ignore a conflicting base. */
export const RevisionInputSchema = RevisionOutputSchema.extend({
  revision_request: RevisionRequestSchema.partial({ base_hash: true, links: true }).extend({
    actions: z.array(revisionAction.extend({ source_step_id: stepId.optional() })).max(50).optional(),
  }),
  blocks: VisualBlocksSchema,
})
export const GeneratedPlanSchema = z.object({ title: text(160), ...business.partial().shape, steps: PlanSchema.shape.steps, execution: ExecutionProposalSchema.optional(), blocks: VisualBlocksSchema }).strict().superRefine(validateSteps)
/** Required legacy fields remain strict. The Codex adapter encodes optional stage contracts as nullable. */
export const PlanningOutputSchema = z.object({ title: GeneratedPlanSchema.shape.title, blocks: VisualBlocksSchema, steps: z.array(PlanSchema.shape.steps.element.extend({
  agent_id: text(100),
  references: z.array(HistoryReferenceSchema).max(6),
  reuse_artifact_ids: PlanSchema.shape.steps.element.shape.reuse_artifact_ids.unwrap(),
  input_files: PlanSchema.shape.steps.element.shape.input_files.unwrap(),
  output_files: PlanSchema.shape.steps.element.shape.output_files.unwrap(),
  write_paths: PlanSchema.shape.steps.element.shape.write_paths.unwrap(),
})).min(1).max(50).overwrite(normalizeRelease) }).strict()
/** New plans and meetings share the online default. Only ordinary planning renders visual blocks. */
const formalOutput = PlanningOutputSchema.extend({ ...business.shape, execution: ExecutionProposalSchema })
export const FormalOutputSchema = formalOutput.superRefine(validateSteps)
export const MeetingPlanSchema = formalOutput.omit({ blocks: true }).superRefine(validateSteps)
export const EnvelopeSchema = z.object({ expected_version: version, runtime: z.union([RuntimeIdSchema, z.literal('agent_profiles')]),
  workspace_mode: z.literal('isolated').optional(),
  workspace_inputs: workspaceInputs,
  working_directory: text(1024).refine(projectDirectory, '请使用 Windows 项目绝对路径，不能使用个人目录根、磁盘根或 AppData'),
  tools: z.array(text(120)).max(32), external_data: text(2000), max_workers: z.number().int().min(1).max(MAX_PLAN_WORKERS),
  network_access: z.boolean().default(true),
}).strict()
export const ApprovalSchema = z.object({ expected_version: version, stage: z.enum(['plan', 'execution', 'delivery']),
  acknowledged_restart: z.literal(true).optional(),
  target_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/), decision: z.enum(['approve', 'reject']),
  execution_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
}).strict().refine(value => !value.execution_hash || value.stage === 'plan' && value.decision === 'approve', '合并授权只能用于确认计划并执行')
export const VersionSchema = z.object({ expected_version: version }).strict()
