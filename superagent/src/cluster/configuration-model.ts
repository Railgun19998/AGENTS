/** Editable local runtime and agent profiles, stored in the existing SQLite KV repository. */
import type { AgentRole, RuntimeId } from './model.ts'

export const ROLE_NAMES: Record<AgentRole, string> = { orchestrator: '总控', researcher: '研究', executor: '实现', analyst: '分析',
  document_builder: '文档制作', verifier: '验证', reporter: '汇报制作' }
export const ROLE_DESCRIPTIONS: Record<AgentRole, string> = {
  orchestrator: '理解用户目标与约束，按各 Agent 的职责选择具体成员，拆解任务、安排依赖和验收标准；统一转达问题、汇报进度与交付结果。',
  researcher: '围绕指定问题检索文献与原始资料，核对来源、时效和适用条件；整理带引用的事实、证据与分歧，供分析和制作角色使用。',
  executor: '根据已确认方案实现代码、修复问题或执行操作；遵守工作目录与工具范围，运行必要检查，提交实际改动、结果和未完成事项。',
  analyst: '检查数据质量、单位与实验条件，执行计算、统计或建模分析；区分实测值、缺失值与推断，交付可复核的方法、结果和局限。',
  document_builder: '将已核实的资料整理为可编辑文档，处理结构、表格、引用与排版；生成真实文件并检查预览，提交文件路径和待确认内容。',
  verifier: '对确定版本的成果进行独立验收，核对需求、数据来源、计算、文件和测试证据；报告通过项、缺陷、复现步骤与未验证边界。',
  reporter: '面向指定听众、时长和汇报目标制作可编辑 PPT、逐页讲解词、演讲稿与配套材料；核对图表与来源，检查实际文件并交回总控安排验收。',
}
export const roleName = (role: AgentRole): string => Object.hasOwn(ROLE_NAMES, role) ? ROLE_NAMES[role]! : role
export interface ProfileText { id: string; name: string; content: string }
export interface ProjectSkill extends ProfileText { description: string; version: number }
export interface SkillLibrary { version: number; items: ProjectSkill[] }
export interface InstallSkill { name: string; description: string; content: string; expected_version: number }
export interface ChatReplies { success: string; failure: string }
export const DEFAULT_CHAT_REPLIES: ChatReplies = { success: '任务已完成，已向总控提交结果。', failure: '任务未完成，已向总控说明原因。' }
export const DEFAULT_CHAT_DISPATCH = '请开始处理分配的任务。'
export interface AgentFields {
  name: string; description: string; role: AgentRole; runtime: RuntimeId; model: string; enabled: boolean
  agent_md: string; skills: ProfileText[]; prompts: ProfileText[]; skill_ids?: string[]; reasoning_effort?: string
  chat_replies?: ChatReplies
  chat_dispatch?: string
}
export interface AgentProfile extends AgentFields { id: string; version: number }
export interface ConnectionCheck {
  status: 'reachable' | 'available' | 'failed' | 'unsupported'; detail: string; checked_at: string; duration_ms: number
}
export interface RuntimeFields { path: string; model: string; api_key_env: string }
export interface RuntimeConfiguration extends RuntimeFields { version: number; last_check?: ConnectionCheck; api_key_saved?: boolean; label?: string; api_key_optional?: boolean }
export interface ProfileVersion { expected_version: number }
export interface SaveRuntime extends RuntimeFields, ProfileVersion { api_key?: string; label?: string }
export interface CreateLocalRuntime { label: string; path: string; model: string }
export interface SaveAgent extends AgentFields, ProfileVersion {}
export interface SaveAgentModel extends ProfileVersion { model: string; reasoning_effort?: string }
export interface RuntimeModel { id: string; label: string; reasoning_efforts?: { id: string; label: string }[]; default_reasoning_effort?: string
  reasoning_status?: 'supported' | 'unsupported' | 'unknown'; reasoning_detail?: string }
export interface RuntimeModels { models: RuntimeModel[]; default_model: string; default_reasoning_effort?: string }
export interface RuntimeCatalog extends RuntimeModels {
  runtime: RuntimeId; status: 'available' | 'unavailable' | 'unsupported'; detail: string
}
export interface AgentModels extends RuntimeModels {
  agent_id: string; version: number; runtime: RuntimeId; configured_model: string; current_model: string; configured_reasoning_effort?: string
  status: 'available' | 'unavailable' | 'unsupported'; detail: string
}
export interface ProxySettings { mode: 'environment' | 'direct' | 'manual'; url: string; no_proxy: string }
export interface HarnessSettings { version: number; proxy: ProxySettings; lan_port: number; permission_mode?: import('./workflow-permissions.ts').PermissionMode }
export interface SaveHarness extends ProfileVersion { proxy: ProxySettings; lan_port: number; permission_mode?: import('./workflow-permissions.ts').PermissionMode }
export interface ClusterConfiguration { runtimes: Partial<Record<RuntimeId, RuntimeConfiguration>>; agents: AgentProfile[]; harness?: HarnessSettings; skill_library?: SkillLibrary }
export type MasterPromptPurpose = 'meeting' | 'consultation' | 'chat' | 'plan' | 'task_message' | 'diagnostic' | 'preflight_failure' | 'result' | 'self_check'
  | 'memory' | 'project_memory' | 'permission_review' | 'format_correction' | 'attachment_read'
export interface ReasoningConfiguration { runtime: RuntimeConfiguration; agent: AgentProfile; proxy?: ProxySettings; mode?: 'agent' | 'plan'; context_protocol?: string
  /** Host-selected scene, independent of a task's persistent workflow mode. Never changes execution permissions. */
  prompt_purpose?: MasterPromptPurpose
  /** Invocation-local native text history; never enables execution tools or enters approved snapshots. */
  text_session?: { id?: string; key: string; started: (id: string) => void }
  attachments?: import('./attachment-model.ts').ModelAttachment[]
  /** Logical input boundary. Attachment-bearing native history is retired only between inputs. */
  attachment_context?: { turn: string; request: string; archived: boolean; batch?: string }
  attachment_limits?: Partial<typeof import('./attachment-model.ts').ATTACHMENT_BATCH_BUDGET>
  /** Invocation-local callback; never persisted in approved configuration snapshots. */
  on_token_usage?: (update: import('./token-usage.ts').TokenUsageUpdate) => void
  /** Invocation-local process channel; never enters approved snapshots, results or memory. */
  on_progress?: (update: import('./progress-broadcast.ts').ProgressUpdate) => void
  /** Adapter text channel only. Reasoning and tool arguments never enter this callback. */
  on_runtime_text?: (event: { thread_id: string; message_id?: string; type: 'delta' | 'message' | 'end'; text?: string }) => void
  input_id?: string
  task_id?: string
  output_finalized_by_host?: boolean
  visible_output?: import('../executor/adapters/visible-output.ts').VisibleOutputContext }
