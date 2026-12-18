/** Single-agent chat keeps native tools, but never authorizes delegation. */
import { invalidateAgyHooksCache, verifyAgyHooks } from './agy-preflight.ts'
import { nativeRuleIdentity, type NativeSession } from './native-session.ts'
import { acquireAgyRules } from './agy-rule-cache.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'

export const SINGLE_AGENT_INSTRUCTIONS = '禁止调用当前运行时原生的子 Agent、委派、团队、swarm 或 teamwork 工具，也不得借助命令、MCP、插件绕过此限制私自拉起或恢复子 Agent。AGENTS 宿主在本轮协议与输出 Schema 中明确提供的结构化协作动作（如 consult_agents、invite_planner、request_team）不受此原生工具限制。'
export const CLAUDE_DELEGATION_TOOLS = ['Agent', 'Task', 'TeamCreate', 'TeamDelete', 'SendMessage']
export function delegationTool(name: string): boolean {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, '')
  return /subagent|spawnagent|invokeagent|delegate|teamwork|swarm/.test(normalized)
    || ['agent', 'task', 'teamcreate', 'teamdelete', 'sendmessage', 'sendinput', 'resumeagent', 'closeagent', 'waitagent'].includes(normalized)
}
const guardSource = `let input = ''
process.stdin.on('data', value => input += value)
process.stdin.on('end', () => {
  let decision = 'deny'
  try {
    const call = JSON.parse(input).toolCall
    const name = String(call?.name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '')
    const forbidden = /subagent|spawnagent|invokeagent|delegate|teamwork|swarm/.test(name)
      || ['agent','task','teamcreate','teamdelete','sendmessage','sendinput','resumeagent','closeagent','waitagent'].includes(name)
    const localReadonlyTools = ['read','readfile','viewfile','viewfileoutline','viewcodeitem','glob','grep','listdirectory','listdir','search','searchfiles','findbyname','think','finish']
    const networkReadonlyTools = ['readurl','websearch','searchweb','webfetch']
    const readonlyAllowed = localReadonlyTools.includes(name) || (allowNetwork && networkReadonlyTools.includes(name))
    if (call && name && !forbidden && (!masterReadonly || readonlyAllowed)) decision = 'allow'
  } catch {}
  process.stdout.write(JSON.stringify({ decision, reason: 'AGENTS single-agent chat prohibits delegation.' }) + '\\n')
})
`
/** Add a private workspace containing only our hook; never overwrite project/global customizations. */
export async function agyChatGuard(session: NativeSession, binary: string, prefix: string[],
  configuration: ReasoningConfiguration | undefined, signal: AbortSignal, base?: string, timeout_ms?: number) {
  const source = `const masterReadonly = ${session.purpose === 'master_readonly'}\nconst allowNetwork = ${session.network_access !== false}\n` + guardSource
  const command = `"${session.environment?.kind === 'docker' ? 'node' : process.execPath}" -e "eval(Buffer.from('${Buffer.from(source).toString('base64')}','base64').toString())"`
  const lease = await acquireAgyRules(base, { ...nativeRuleIdentity(configuration, session), kind: 'chat_guard' }, {
    'guard.cjs': source, '.agents/hooks.json': JSON.stringify({ 'agents-single-chat': {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: 5 }] }],
    } }),
  }, signal, session)
  const directory = lease.directory
  const hookCheck = { binary, prefix, cwd: session.directory, environment: session.environment, configuration, signal, timeout_ms,
    guard: 'agents-single-chat' as const, command, args: ['--add-dir', directory] }
  try {
    await verifyAgyHooks(hookCheck)
    return { ...lease, invalidate: () => invalidateAgyHooksCache(hookCheck) }
  } catch (error) { await lease.close(); throw error }
}
