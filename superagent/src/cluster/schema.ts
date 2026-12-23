/** Validate untrusted HTTP/model input before it can become a plan or an authorization scope. */
import { z } from 'zod'
import { independentVerification } from './model.ts'
import { RUNTIME_IDS } from './model.ts'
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
export const GoalSchema = z.object({ goal: text(16000), mode: z.enum(['agent', 'plan']).optional(), project_id: text(100).optional(), attachment_ids: AttachmentIds.optional(), permission_mode: PermissionModeSchema.optional() }).strict()
  .refine(value => value.mode !== 'plan' || !!value.project_id, { message: '正式计划需要选择所属项目；普通对话可直接发送。', path: ['project_id'] })
export const AssignProjectSchema = z.object({ expected_version: version, project_id: text(100) }).strict()
export const HistoryReferenceSchema = z.object({ text: text(2000), source_task_id: text(100), source_ids: z.array(z.number().int().positive()).min(1).max(6) }).strict()
export const ChatOutputSchema = z.object({ title: text(160), reply: text(32000), blocks: VisualBlocksSchema }).strict()
export const RequestPlanSchema = z.object({ expected_version: version, feedback: z.string().trim().max(16000), attachment_ids: AttachmentIds.optional(),
  intent: z.enum(['diagnose', 'retry']).optional() }).strict()
  .refine(value => value.intent !== 'diagnose' || !!value.feedback, { message: '请填写需要总控解释的问题。', path: ['feedback'] })
/** The master proposes settings; only owner approval may turn them into an execution grant. */
export const ExecutionProposalSchema = z.object({ runtime: z.literal('agent_profiles'),
  working_directory: text(1024).refine(projectDirectory, '请选择具体项目绝对路径'),
  tools: z.array(z.enum(['native', 'native-read-only'])).length(1), network_access: z.boolean().default(true),
  external_data: text(2000), max_workers: z.number().int().min(1).max(8),
}).strict()
export const PlanSchema = z.object({ expected_version: version, steps: z.array(z.object({
  id: text(64).regex(/^[a-zA-Z0-9_-]+$/), role: AgentRoleSchema, agent_id: text(100).optional(), title: text(300), acceptance: text(4000),
  depends_on: z.array(text(64)).max(50),
  references: z.array(HistoryReferenceSchema).max(6).optional(),
  reuse_artifact_ids: z.array(text(100)).max(100).refine(ids => new Set(ids).size === ids.length, '复用成果编号不能重复').optional(),
  input_files: z.array(z.object({ path: text(1024), from_step: text(64) }).strict()).max(24).optional(),
  output_files: z.array(text(1024)).max(24).optional(),
  write_paths: z.array(text(1024)).max(64).optional(),
}).strict()).min(1).max(50), execution: ExecutionProposalSchema.optional() }).strict().superRefine(({ steps }, ctx) => {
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
  for (const [index, step] of steps.entries()) {
    for (const path of [...step.output_files ?? [], ...(step.input_files ?? []).map(file => file.path)]) {
      try { normalizeFilePath(path) }
      catch { ctx.addIssue({ code: 'custom', message: '文件声明必须使用项目内安全相对路径', path: ['steps', index] }) }
    }
    for (const path of step.write_paths ?? []) {
      try { if (path !== '.') normalizeFilePath(path) } catch { ctx.addIssue({ code: 'custom', message: '写入声明必须使用项目内安全相对路径', path: ['steps', index, 'write_paths'] }) }
    }
    if (independentVerification(step) && step.write_paths?.some(write => write === '.' || step.input_files?.some(file => file.path === write || file.path.startsWith(write + '/'))))
      ctx.addIssue({ code: 'custom', message: '独立验证角色不能声明写入被验收成果', path: ['steps', index, 'write_paths'] })
    if (independentVerification(step) && step.output_files?.length)
      ctx.addIssue({ code: 'custom', message: '独立验收步骤的 output_files 必须为空，独立报告路径仅填入 write_paths', path: ['steps', index, 'output_files'] })
    for (const file of step.input_files ?? []) {
      const reachable = (id: string, seen = new Set<string>()): boolean => {
        if (seen.has(id)) return false
        seen.add(id)
        return (byId.get(id)?.depends_on ?? []).some(dependency => dependency === file.from_step || reachable(dependency, seen))
      }
      if (!byId.has(file.from_step) || !reachable(step.id)) ctx.addIssue({ code: 'custom', message: '输入文件来源必须是依赖中的上游步骤', path: ['steps', index, 'input_files'] })
    }
  }
})
export const GeneratedPlanSchema = z.object({ title: text(160), steps: PlanSchema.shape.steps, execution: ExecutionProposalSchema.optional(), blocks: VisualBlocksSchema }).strict().superRefine((value, ctx) => {
  const result = PlanSchema.safeParse({ expected_version: 1, steps: value.steps })
  if (!result.success) for (const issue of result.error.issues) ctx.addIssue({ code: 'custom', message: issue.message, path: issue.path })
})
/** Native structured output requires every property; stored legacy plans keep references optional. */
export const PlanningOutputSchema = z.object({ title: GeneratedPlanSchema.shape.title, blocks: VisualBlocksSchema, steps: z.array(PlanSchema.shape.steps.element.extend({
  agent_id: text(100),
  references: z.array(HistoryReferenceSchema).max(6),
  reuse_artifact_ids: PlanSchema.shape.steps.element.shape.reuse_artifact_ids.unwrap(),
  input_files: PlanSchema.shape.steps.element.shape.input_files.unwrap(),
  output_files: PlanSchema.shape.steps.element.shape.output_files.unwrap(),
  write_paths: PlanSchema.shape.steps.element.shape.write_paths.unwrap(),
})).min(1).max(50) }).strict()
export const EnvelopeSchema = z.object({ expected_version: version, runtime: z.union([RuntimeIdSchema, z.literal('agent_profiles')]),
  working_directory: text(1024).refine(projectDirectory, '请使用 Windows 项目绝对路径，不能使用个人目录根、磁盘根或 AppData'),
  tools: z.array(text(120)).max(32), external_data: text(2000), max_workers: z.number().int().min(1).max(8),
  network_access: z.boolean().default(true),
}).strict()
export const ApprovalSchema = z.object({ expected_version: version, stage: z.enum(['plan', 'execution', 'delivery']),
  target_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/), decision: z.enum(['approve', 'reject']),
  execution_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional(),
}).strict().refine(value => !value.execution_hash || value.stage === 'plan' && value.decision === 'approve', '合并授权只能用于确认计划并执行')
export const VersionSchema = z.object({ expected_version: version }).strict()
