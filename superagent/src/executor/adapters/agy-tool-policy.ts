/** Host-generated AGY profiles. Empty tool arrays can implicitly select defaults. */
import { canAskForAgyRead } from './agy-planning-read.ts'
import { AGY_READ, AGY_QUESTION, AGY_FINISH } from '../../cluster/tool-names.ts'
import type { NativeSession } from './native-session.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'

/** Reports failure to enforce the selected AGY tool profile. */
export class AgyProfileError extends Error {
  constructor(message: string, readonly reason: string) { super(message) }
}

/** Interactive writable workers use the ACP approval channel and systemPrompt.append.
 * Read-only and skip-permission grants need an explicit tool inventory before dispatch. */
export function agyScopedProfile(session: Pick<NativeSession, 'no_subagents' | 'delegation_policy' | 'permission_mode' | 'read_only' | 'isolated_workspace' | 'direct_workspace'>) {
  return !!(session.isolated_workspace || session.direct_workspace || session.no_subagents || session.read_only || session.delegation_policy && session.permission_mode === 'full')
}

type ProfileSession = Pick<NativeSession, 'read_only' | 'network_access'> & Partial<NativeSession>
/** Negotiation belongs to the ACP connection. A peer turn reuses its producer's profile and process. */
export function agyFormCapability(session?: ProfileSession, config?: ReasoningConfiguration) {
  if (config?.auxiliary_instruction || session?.peer_answer && !session.formal_worker) return false
  if (!session || session.purpose === 'master_readonly' || session.investigation_tools)
    return !!config?.ask_user && ['chat', 'plan', 'task_message', 'result'].includes(config.prompt_purpose ?? '')
  return !!(session.formal_worker || session.no_subagents && (!config?.prompt_purpose || config.prompt_purpose === 'chat'))
}

/** Eligibility is checked again for each invocation, including on a warm transport. */
export function agyCanAsk(session?: ProfileSession, config?: ReasoningConfiguration) {
  return !session?.peer_answer && agyFormCapability(session, config)
}

export function agyTools(session: ProfileSession, config?: ReasoningConfiguration, previewRead = false) {
  const ask = agyFormCapability(session, config) ? [AGY_QUESTION] : []
  // AGY 1.6.4 still advertises retired lookup names at init. Its registry
  // explicitly rejects all three. Never add an MCP substitute for them.
  if (session.investigation_tools || session.purpose === 'master_readonly' || session.read_only) {
    const archive = session.read_paths?.length && session.directory && canAskForAgyRead({ ...session, directory: session.directory })
    const native = !!(previewRead || session.investigation_tools?.nativeRead || session.agy_read || archive)
    const web = !session.investigation_tools && session.network_access
    const images = web && session.agy_chat_images && !session.isolated_workspace && !session.direct_workspace && !session.purpose && !session.peer_answer &&
      !session.formal_worker && !config?.auxiliary_instruction && config?.prompt_purpose === 'chat'
    return [...native ? [AGY_READ] : [], ...images ? ['generate_image'] : [], ...web ? ['search_web'] : [], ...!native && !web ? [AGY_FINISH] : [], ...ask]
  }
  return [AGY_READ, 'edit_file', 'write_to_file', 'run_command', 'command_status', 'send_command_input',
    // Image generation has a separate output directory outside the leased workspace.
    ...session.network_access ? session.isolated_workspace || session.direct_workspace ? ['search_web'] : ['generate_image', 'search_web'] : [], ...ask]
}

/** The selected worker tools, not the CLI-wide init inventory, govern this prompt. */
export function agyBackgroundInstructions(session: ProfileSession, config?: ReasoningConfiguration) {
  if (session.peer_answer || config?.auxiliary_instruction || config?.prompt_purpose === 'format_correction') return ''
  const tools = agyTools(session, config)
  return ['run_command', 'command_status', 'send_command_input'].every(name => tools.includes(name))
    ? '提交最终工作报告前，检查当前会话中由自己启动的后台任务。确认不再需要的任务应主动终止，仍需执行的任务应等待完成并核实结果。不得误停用户或其他 Agent 的任务，不得在后台任务状态不明时宣称工作已完成。' : ''
}

export function agyProfile(name: string, tools: string[], instructions: string, mcpServers: string[] = []) {
  if (!tools.length) throw new AgyProfileError('AGY 工具白名单不能为空。', '空白名单')
  // AGY 1.6.4 silently skips the entire profile if a server is a bare string.
  // Name-only references bind to session/new or session/load, never an inherited server list.
  const servers = JSON.stringify(mcpServers.map(name => ({ name })))
  return `---
name: ${name}
description: Host-scoped AGY session
mainAgent: true
subagent: false
excludeDefaultComponents: true
tools: [${tools.join(', ')}]
inheritMcp: false
mcpServers: ${servers}
skills: []
plugins: []
commandExecutionPolicy: ${tools.includes('run_command') ? 'sandbox' : 'off'}
---
${instructions}
`
}

