/** Validate untrusted HTTP/model input before it can become a plan or an authorization scope. */
import { z } from 'zod'
import { independentVerification, MAX_PLAN_WORKERS, ROLES } from './model.ts'
import { RUNTIME_IDS, type PlanningJob, type RuntimeId } from './model.ts'
import { projectDirectory } from './paths.ts'
import { AttachmentIds } from './attachments.ts'
import { PermissionModeSchema } from './workflow-permissions.ts'
import { VisualBlocksSchema } from './visual-model.ts'
import { normalizeFilePath } from './file-storage.ts'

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
const NativeChatOutputSchema = ChatOutputSchema.extend({ reply: z.string().trim().min(1) })
export function chatOutputSchema(runtime: RuntimeId, kind: PlanningJob['kind'] = 'chat') {
  return kind === 'chat' && (runtime === 'codex_app_server' || runtime === 'antigravity_cli' || runtime === 'claude_cli')
    ? NativeChatOutputSchema : ChatOutputSchema
}
export const RequestPlanSchema = z.object({ expected_version: version, feedback: z.string().trim().max(16000), attachment_ids: AttachmentIds.optional(),
  intent: z.enum(['diagnose', 'retry']).optional() }).strict()
  .refine(value => value.intent !== 'diagnose' || !!value.feedback, { message: '请填写需要总控解释的问题。', path: ['feedback'] })
/** The master proposes settings; only owner approval may turn them into an execution grant. */
export const ExecutionProposalSchema = z.object({ runtime: z.literal('agent_profiles'),
  working_directory: text(1024).refine(projectDirectory, '请选择具体项目绝对路径'),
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
export const PlanSchema = z.object({ expected_version: version, ...business.partial().shape, steps: z.array(z.object({
  phase: text(120).optional(), id: text(64).regex(/^[a-zA-Z0-9_-]+$/), role: AgentRoleSchema, agent_id: text(100).optional(), title: text(300), acceptance: text(4000),
  duty: z.literal('document').optional(),
  exclusive_resources: z.array(text(100).toLowerCase().refine(key =>
    /^(?:db|device):[\p{L}\p{N}_.-]+$/u.test(key) || /^port:[1-9]\d{0,4}$/.test(key) && Number(key.slice(5)) <= 65535,
  '独占资源须用 db:别名、device:别名或 port:端口号，不可包含连接凭据')).max(24).optional(),
  depends_on: z.array(text(64)).max(50),
  acceptance_items: z.array(acceptanceItem).max(100).optional(),
  requires_acceptance: z.array(acceptanceId).max(100).optional(),
  release_after_verification: z.array(text(64)).max(50).optional(),
  references: z.array(HistoryReferenceSchema).max(6).optional(),
  reuse_artifact_ids: z.array(text(100)).max(100).refine(ids => new Set(ids).size === ids.length, '复用成果编号不能重复').optional(),
  reference_artifact_ids: z.array(text(100)).max(100).refine(ids => new Set(ids).size === ids.length, '历史参考编号不能重复').optional(),
  input_files: z.array(z.object({ path: text(1024), from_step: text(64) }).strict()).max(24).optional(),
  output_files: z.array(text(1024)).max(24).optional(),
  write_paths: z.array(text(1024)).max(64).optional(),
}).strict()).min(1).max(50).overwrite(normalizeRelease), execution: ExecutionProposalSchema.optional() }).strict().superRefine(({ steps, execution }, ctx) => {
  const byId = new Map(steps.map(step => [step.id, step]))
  if (byId.size !== steps.length) ctx.addIssue({ code: 'custom', message: '步骤编号不能重复', path: ['steps'] })
  const visiting = new Set<string>(), visited = new Set<string>()
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return false
    if (visited.has(id)) return true
    visiting.add(id)
    for (const dependency of byId.get(id)?.depends_on ?? []) if (!byId.has(dependency) || !visit(dependency)) return false
    visiting.delete(id); visited.add(id)
    return true
  }
  if (steps.some(step => !visit(step.id))) ctx.addIssue({ code: 'custom', message: '依赖必须存在，且不能包含循环', path: ['steps'] })
  const declared = new Map(steps.map(step => [step.id, step.output_files?.map(fileKey)]))
  const products = [...new Set([...declared.values()].flatMap(list => list ?? []))]
  const owners = new Set(steps.map(step => step.agent_id ?? step.role))
  const itemSources = new Map<string, string>()
  const releaseTargets = new Set<string>()
  for (const [index, step] of steps.entries()) {
    for (const [i, id] of (step.release_after_verification ?? []).entries()) {
      const target = byId.get(id)
      if (!independentVerification(step) || !target || target.role === 'verifier' || !step.depends_on.includes(id) || releaseTargets.has(id))
        ctx.addIssue({ code: 'custom', message: '只有独立验收步骤可指定释放直接依赖的非验证工作项，各目标在计划内只能声明一次',
          path: ['steps', index, 'release_after_verification', i] })
      releaseTargets.add(id)
    }
    if (step.duty && [...ROLES, 'planner', 'reporter'].includes(step.role))
      ctx.addIssue({ code: 'custom', message: '仅自定义文档制作角色可声明文档职责', path: ['steps', index, 'duty'] })
    if (step.reference_artifact_ids?.some(id => step.reuse_artifact_ids?.includes(id)))
      ctx.addIssue({ code: 'custom', message: '同一步骤不能将同一成果同时列为历史参考和交付复用', path: ['steps', index, 'reference_artifact_ids'] })
    const items = step.acceptance_items ?? []
    const path = ['steps', index, 'acceptance_items']
    if (items.length && !independentVerification(step))
      ctx.addIssue({ code: 'custom', message: '只有独立验收步骤可声明验收场景', path })
    if (items.length && items.every(item => item.defer))
      ctx.addIssue({ code: 'custom', message: '每组验收场景至少保留一个必要项', path })
    for (const [i, item] of items.entries()) {
      if (itemSources.has(item.id))
        ctx.addIssue({ code: 'custom', message: '验收场景编号须在整个计划内唯一', path: [...path, i, 'id'] })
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
      ctx.addIssue({ code: 'custom', message: '依赖编号不能重复', path: ['steps', index, 'depends_on'] })
    for (const [i, { defer }] of (step.acceptance_items ?? []).entries()) {
      if (!defer) continue
      const path = ['steps', index, 'acceptance_items', i, 'defer']
      if (!owners.has(defer.owner)) ctx.addIssue({ code: 'custom', message: '补验负责人须为本计划成员', path: [...path, 'owner'] })
      if (defer.due_step !== step.id && !dependsOn(defer.due_step, step.id))
        ctx.addIssue({ code: 'custom', message: '补验节点须为当前验收步骤或其下游步骤', path: [...path, 'due_step'] })
    }
    const required = step.requires_acceptance ?? []
    if (new Set(required).size !== required.length || required.some(id => !itemSources.has(id) || !dependsOn(step.id, itemSources.get(id)!)))
      ctx.addIssue({ code: 'custom', message: '所需验收场景必须来自上游步骤，且不能重复', path: ['steps', index, 'requires_acceptance'] })
    for (const path of [...step.output_files ?? [], ...(step.input_files ?? []).map(file => file.path)]) {
      try { normalizeFilePath(path) }
      catch { ctx.addIssue({ code: 'custom', message: '文件声明必须使用项目内安全相对路径', path: ['steps', index] }) }
    }
    for (const path of step.write_paths ?? []) {
      try { if (path !== '.') normalizeFilePath(path) } catch { ctx.addIssue({ code: 'custom', message: '写入声明必须使用项目内安全相对路径', path: ['steps', index, 'write_paths'] }) }
    }
    const writes = step.write_paths?.map(fileKey)
    if (execution?.tools.includes('native-read-only') && (writes?.length || step.output_files?.length))
      ctx.addIssue({ code: 'custom', message: '只读工具与文件写入或输出声明冲突，请核对交付目标与授权范围', path: ['steps', index, 'write_paths'] })
    if (independentVerification(step) && step.output_files?.length)
      ctx.addIssue({ code: 'custom', message: '独立验收步骤的 output_files 必须为空，独立报告路径仅填入 write_paths', path: ['steps', index, 'output_files'] })
    if (independentVerification(step)) {
      const protectedFiles = [...products, ...step.input_files?.map(file => fileKey(file.path)) ?? []]
      if (writes?.some(write => write === '.' || protectedFiles.some(file => containsPath(write, file) || containsPath(file, write))))
        ctx.addIssue({ code: 'custom', message: '独立验证角色不能声明写入被验收成果', path: ['steps', index, 'write_paths'] })
    }
    if (writes && declared.get(step.id)?.some(file => !writes.some(write => containsPath(write, file))))
      ctx.addIssue({ code: 'custom', message: '交付文件必须位于本步骤声明的写入范围内', path: ['steps', index, 'output_files'] })
    for (const file of step.input_files ?? []) {
      if (!byId.has(file.from_step) || !dependsOn(step.id, file.from_step)) ctx.addIssue({ code: 'custom', message: '输入文件来源必须是依赖中的上游步骤', path: ['steps', index, 'input_files'] })
      const outputs = declared.get(file.from_step)
      // Two-stage manual plans may name a file before its producer has declared outputs. Delivery still requires actual registration.
      if (execution && outputs && !outputs.includes(fileKey(file.path))) ctx.addIssue({ code: 'custom', message: '上游步骤未声明交付该输入文件', path: ['steps', index, 'input_files'] })
    }
  }
})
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
function validateGenerated(value: Pick<z.infer<typeof PlanSchema>, 'steps' | 'execution'>, ctx: z.RefinementCtx) {
  const result = PlanSchema.safeParse({ expected_version: 1, steps: value.steps, execution: value.execution })
  if (!result.success) for (const issue of result.error.issues) ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path })
}
export const GeneratedPlanSchema = z.object({ title: text(160), ...business.partial().shape, steps: PlanSchema.shape.steps, execution: ExecutionProposalSchema.optional(), blocks: VisualBlocksSchema }).strict().superRefine(validateGenerated)
/** Required legacy fields remain strict. The Codex adapter encodes optional stage contracts as nullable. */
export const PlanningOutputSchema = z.object({ title: GeneratedPlanSchema.shape.title, blocks: VisualBlocksSchema, steps: z.array(PlanSchema.shape.steps.element.extend({
  agent_id: text(100),
  references: z.array(HistoryReferenceSchema).max(6),
  reuse_artifact_ids: PlanSchema.shape.steps.element.shape.reuse_artifact_ids.unwrap(),
  input_files: PlanSchema.shape.steps.element.shape.input_files.unwrap(),
  output_files: PlanSchema.shape.steps.element.shape.output_files.unwrap(),
  write_paths: PlanSchema.shape.steps.element.shape.write_paths.unwrap(),
})).min(1).max(50).overwrite(normalizeRelease) }).strict()
/** New plans explicitly declare their network scope. Only ordinary planning renders visual blocks. */
const formalOutput = PlanningOutputSchema.extend({ ...business.shape,
  execution: ExecutionProposalSchema.extend({ network_access: z.boolean() }) })
export const FormalOutputSchema = formalOutput.superRefine(validateGenerated)
export const MeetingPlanSchema = formalOutput.omit({ blocks: true }).superRefine(validateGenerated)
export const EnvelopeSchema = z.object({ expected_version: version, runtime: z.union([RuntimeIdSchema, z.literal('agent_profiles')]),
  working_directory: text(1024).refine(projectDirectory, '请使用 Windows 项目绝对路径，不能使用个人目录根、磁盘根或 AppData'),
  tools: z.array(text(120)).max(32), external_data: text(2000), max_workers: z.number().int().min(1).max(MAX_PLAN_WORKERS),
  network_access: z.boolean().default(true),
}).strict()
export const ApprovalSchema = z.object({ expected_version: version, stage: z.enum(['plan', 'execution', 'delivery']),
  target_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/), decision: z.enum(['approve', 'reject']),
  execution_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
}).strict().refine(value => !value.execution_hash || value.stage === 'plan' && value.decision === 'approve', '合并授权只能用于确认计划并执行')
export const VersionSchema = z.object({ expected_version: version }).strict()
