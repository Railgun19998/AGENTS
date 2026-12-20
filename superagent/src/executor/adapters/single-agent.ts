/** Single-agent chat keeps native tools, but never authorizes delegation. */

export const SINGLE_AGENT_INSTRUCTIONS = '禁止调用当前运行时原生的子 Agent、委派、团队、swarm 或 teamwork 工具，也不得借助命令、MCP、插件绕过此限制私自拉起或恢复子 Agent。AGENTS 宿主在本轮协议与输出 Schema 中明确提供的结构化协作动作（如 consult_agents、invite_planner、request_team）不受此原生工具限制。'
export const CLAUDE_DELEGATION_TOOLS = ['Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage']
export function delegationTool(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, '')
  return /subagent|spawnagent|invokeagent|delegate|teamwork|swarm/.test(normalized)
    || ['agent', 'task', 'teamcreate', 'teamdelete', 'sendmessage', 'sendinput', 'resumeagent', 'closeagent', 'waitagent'].includes(normalized)
}
