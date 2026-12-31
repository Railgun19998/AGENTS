/** Structured action identifiers shared by the schemas and their instructions. */
import type { RuntimeId } from './model.ts'

export const INVITE_PLANNER = 'invite_planner'
export const CONSULT_AGENTS = 'consult_agents'
export const REQUEST_TEAM = 'request_team'
export const REQUEST_WORKSPACE = 'request_workspace'
export const PROJECT_GIT = 'project_git'
export const GIT_APPROVAL_METHOD = 'item/projectGit/requestApproval'
export const READ_ATTACHMENTS = 'read_attachments'
export const LIST_ATTACHMENTS = 'list_attachments'
export const SEARCH_HISTORY = 'search_history'
export const INSPECT_HISTORY = 'inspect_history'
export const READ_HISTORY = 'read_history'

// Native identifiers controlled by each runtime's allowlist.
export const AGY_READ = 'read_file'
export const AGY_QUESTION = 'ask_question'
export const AGY_FINISH = 'finish'
export const CLAUDE_QUESTION = 'AskUserQuestion'
export const CODEX_COMMAND = 'readonly_command'
export const DSH_QUESTION = 'ask_user_question'

export const investigationServer = 'agents_read'
export const claudeMcpName = (name: string) => 'mcp__' + investigationServer + '__' + name

/** Only format an existing registration. Dispatch always matches the original name exactly. */
export function exposedName(runtime: RuntimeId, definition: { name: string }): string {
  return runtime === 'claude_cli' ? claudeMcpName(definition.name) : definition.name
}
