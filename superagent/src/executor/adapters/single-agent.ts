/** Single-agent sessions keep native tools, but never authorize delegation. */

export const SINGLE_AGENT_INSTRUCTIONS = '禁止调用当前运行时原生的子 Agent、委派、团队、swarm 或 teamwork 工具，也不得借助命令、MCP、插件绕过此限制私自拉起或恢复子 Agent。AGENTS 宿主在本轮协议与输出 Schema 中明确提供的结构化协作动作（如 consult_agents、invite_planner、request_team）不受此原生工具限制。'
export const CLAUDE_SUBTASK_TOOLS = ['Agent', 'Task']
export const CLAUDE_TEAM_TOOLS = ['TeamCreate', 'TeamDelete', 'SendMessage']
export const CLAUDE_DELEGATION_TOOLS = [...CLAUDE_SUBTASK_TOOLS, ...CLAUDE_TEAM_TOOLS]
const workerDelegation = new Set([...CLAUDE_DELEGATION_TOOLS.map(name => name.toLowerCase()),
  'sendinput', 'resumeagent', 'closeagent', 'waitagent', 'subagent', 'spawnagent', 'spawnsubagent',
  'invokeagent', 'invokesubagent', 'definesubagent', 'managesubagents', 'browsersubagent', 'delegate', 'delegateagent',
  'delegatetoagent', 'delegatetosubagent', 'teamwork', 'swarm'])
/** Match a native identifier, never a display sentence, command, argument or result. */
export function workerDelegationTool(name: unknown): boolean {
  return typeof name === 'string' && /^[a-z0-9_-]+$/i.test(name) && workerDelegation.has(name.toLowerCase().replace(/[_-]/g, ''))
}
export function delegationTool(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, '')
  return /subagent|spawnagent|invokeagent|delegate|teamwork|swarm/.test(normalized)
    || ['agent', 'task', 'teamcreate', 'teamdelete', 'sendmessage', 'sendinput', 'resumeagent', 'closeagent', 'waitagent'].includes(normalized)
}
