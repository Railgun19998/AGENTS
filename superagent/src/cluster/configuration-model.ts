/** Editable local runtime and agent profiles, stored in the existing SQLite KV repository. */
import type { AgentRole, RuntimeId } from './model.ts'

export const ROLE_NAMES: Record<AgentRole, string> = { orchestrator: '总控', researcher: '调研', executor: '执行', analyst: '分析',
  document_builder: '内容制作', verifier: '验证', reporter: '汇报制作' }
const CONTENT_DESCRIPTION = '负责面向目标受众制作可编辑文档、报告、PPT、讲稿与配套说明材料；基于已核实素材编排结构与排版，不编造缺失数据。'
export const ROLE_DESCRIPTIONS: Record<AgentRole, string> = {
  orchestrator: '理解用户目标与约束，按各 Agent 的职责选择具体成员，拆解任务、安排依赖和验收标准；统一转达问题、汇报进度与交付结果。',
  researcher: '负责检索资料、查阅项目源码/文档与核对来源，输出带出处的事实、现状与信息缺口；不负责修改代码或拍板方案。',
  executor: '负责交付可运行的工程改动，执行构建、自测和直接相关回归，复现并修复缺陷，说明版本、启动方法和限制。',
  analyst: '负责数据分析、根因排查、方案对比与风险评估，输出有依据的结论与取舍建议；不负责直接实施工程改动。',
  document_builder: CONTENT_DESCRIPTION,
  verifier: '负责独立操作界面或接口，核查功能、数据一致性和跨模块行为，复现缺陷并复验修复，说明通过、失败和未测范围。',
  reporter: CONTENT_DESCRIPTION,
}
export const roleName = (role: AgentRole): string => Object.hasOwn(ROLE_NAMES, role) ? ROLE_NAMES[role]! : role
export interface ProfileText { id: string; name: string; content: string }
export interface ProjectSkill extends ProfileText { description: string; version: number }
export interface SkillLibrary { version: number; items: ProjectSkill[] }
export interface InstallSkill { name: string; description: string; content: string; expected_version: number }
export interface ChatReplies { success: string; failure: string }
export const DEFAULT_CHAT_REPLIES: ChatReplies = { success: '任务已完成，已向总控提交结果。', failure: '任务未完成，已向总控说明原因。' }
export const DEFAULT_CHAT_DISPATCH = '请开始处理分配的任务。'
/** Codex only. An absent or empty value leaves the CLI's own speed selection intact. */
export type ServiceTier = '' | 'default' | 'priority'
export interface AgentFields {
  name: string; description: string; role: AgentRole; runtime: RuntimeId; model: string; enabled: boolean
  agent_md: string; skills: ProfileText[]; prompts: ProfileText[]; skill_ids?: string[]; reasoning_effort?: string
  service_tier?: ServiceTier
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
export const DEFAULT_RESIDENCY = { idle_seconds: 900, idle_limit: 4 }
export interface RuntimeResidency {
  version: number; idle_seconds: number; idle_limit: number; source: 'default' | 'environment' | 'settings'
}
export interface SaveResidency extends ProfileVersion { idle_seconds: number; idle_limit: number }
export interface SaveRuntime extends RuntimeFields, ProfileVersion { api_key?: string; label?: string }
export interface CreateLocalRuntime { label: string; path: string; model: string }
export interface SaveAgent extends AgentFields, ProfileVersion {}
export interface SaveAgentModel extends ProfileVersion { model: string; reasoning_effort?: string; service_tier?: ServiceTier }
export interface RuntimeModel { id: string; label: string; reasoning_efforts?: { id: string; label: string }[]; default_reasoning_effort?: string
  context_window?: number; max_output_tokens?: number
  fast_mode?: boolean; default_service_tier?: string
  reasoning_status?: 'supported' | 'unsupported' | 'unknown'; reasoning_detail?: string }
export interface RuntimeModels { models: RuntimeModel[]; default_model: string; default_reasoning_effort?: string; default_service_tier?: string }
export interface RuntimeCatalog extends RuntimeModels {
  runtime: RuntimeId; status: 'available' | 'unavailable' | 'unsupported'; detail: string
}
export interface AgentModels extends RuntimeModels {
  agent_id: string; version: number; runtime: RuntimeId; configured_model: string; current_model: string; configured_reasoning_effort?: string
  configured_service_tier?: ServiceTier
  status: 'available' | 'unavailable' | 'unsupported'; detail: string
}
export interface ProxySettings { mode: 'environment' | 'direct' | 'manual'; url: string; no_proxy: string }
export interface HarnessSettings { version: number; proxy: ProxySettings; lan_port: number; permission_mode?: import('./workflow-permissions.ts').PermissionMode }
export interface SaveHarness extends ProfileVersion { proxy: ProxySettings; lan_port: number; permission_mode?: import('./workflow-permissions.ts').PermissionMode }
export interface ClusterConfiguration { runtimes: Partial<Record<RuntimeId, RuntimeConfiguration>>; agents: AgentProfile[]; harness?: HarnessSettings; skill_library?: SkillLibrary }
export type MasterPromptPurpose = 'meeting' | 'meeting_plan' | 'consultation' | 'chat' | 'plan' | 'task_message' | 'diagnostic' | 'preflight_failure' | 'result' | 'self_check'
  | 'memory' | 'project_memory' | 'permission_review' | 'format_correction' | 'attachment_read'
export interface ReasoningConfiguration { runtime: RuntimeConfiguration; agent: AgentProfile; proxy?: ProxySettings; mode?: 'agent' | 'plan'; context_protocol?: string
  /** Transport selected before submission. This is never inferred from message text. */
  output_mode?: 'text' | 'record' | 'legacy'
  /** Bound to one interactive turn. Answers confer no execution permissions. */
  ask_user?: import('../executor/adapters/user-questions.ts').AskUser
  /** Host-only, isolated tool-free inference. Never accepted from Agent profiles. */
  auxiliary_instruction?: string
  auxiliary_output_tokens?: number
  /** Host-selected scene, independent of a task's persistent workflow mode. Never changes execution permissions. */
  prompt_purpose?: MasterPromptPurpose
  /** Host-only receipts for rows appended after the last successful ordinary-chat input. */
  chat_origins?: (string | undefined)[]
  /** Invocation-local native text history; never enables execution tools or enters approved snapshots. */
  text_session?: { id?: string; key: string; started: (id: string) => void }
  attachments?: import('./attachment-model.ts').ModelAttachment[]
  /** Logical input boundary. Attachment-bearing native history is retired only between inputs. */
  attachment_context?: { turn: string; request: string; archived: boolean; batch?: string }
  attachment_limits?: Partial<typeof import('./attachment-model.ts').ATTACHMENT_BATCH_BUDGET>
  /** Invocation-local callback; never persisted in approved configuration snapshots. */
  on_token_usage?: (update: import('./token-usage.ts').TokenUsageUpdate) => void
  /** Child tools use a separate audit stream. Only the two opaque receipt IDs enter usage. */
  on_tool_receipt?: (thread: string, call: string) => void
  /** Invocation-local process channel; never enters approved snapshots, results or memory. */
  /** Host routing of complete assistant messages only. Never inspect thought, progress or tool streams. */
  wait_for_peer?: () => Promise<void>
  on_peer_text?: (text: string, thread: string, message?: string, replyOnly?: boolean) => boolean
  /** Local query in the active API tool loop. Never exposed as a project tool. */
  list_task_members?: (thread: string, turn: string) => { step_id: string; agent_id: string; name: string; title: string; state: string; contactable: boolean }[]
  on_progress?: (update: import('./progress-broadcast.ts').ProgressUpdate) => void
  /** Host-only display observer for the effective model and ends of public thought segments. */
  on_thought_boundary?: (model?: string) => void
  /** Adapter text channel only. Reasoning and tool arguments never enter this callback. */
  on_runtime_text?: (event: { thread_id: string; message_id?: string; type: 'delta' | 'message' | 'end'; text?: string }) => void
  input_id?: string
  task_id?: string
  ticket_id?: string
  output_finalized_by_host?: boolean
  visible_output?: import('../executor/adapters/visible-output.ts').VisibleOutputContext }
