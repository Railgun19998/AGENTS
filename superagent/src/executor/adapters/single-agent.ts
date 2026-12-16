/** Single-agent chat keeps native tools, but never authorizes delegation. */
import { verifyAgyHooks } from './agy-preflight.ts'
import { nativeRuleIdentity, type NativeSession } from './native-session.ts'
import { acquireAgyRules } from './agy-rule-cache.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'

export const SINGLE_AGENT_INSTRUCTIONS = '本次是普通对话。根据用户目标使用当前运行时自身工具实际完成工作，沿用选定操作权限；无需开启正式计划或进行阶段确认。禁止启动、调用、恢复子 Agent，禁止委派、团队、swarm、teamwork 或借助命令、MCP、插件绕过此限制。所有工作由当前 Agent 自己完成。'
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
    const readonlyTools = ['read','readfile','viewfile','viewfileoutline','viewcodeitem','glob','grep','listdirectory','listdir','search','searchfiles','findbyname','readurl','websearch','searchweb','webfetch','think','finish']
    if (call && name && !forbidden && (!masterReadonly || readonlyTools.includes(name))) decision = 'allow'
  } catch {}
  process.stdout.write(JSON.stringify({ decision, reason: 'AGENTS single-agent chat prohibits delegation.' }) + '\\n')
})
`
/** Add a private workspace containing only our hook; never overwrite project/global customizations. */
export async function agyChatGuard(session: NativeSession, binary: string, prefix: string[],
  configuration: ReasoningConfiguration | undefined, signal: AbortSignal, base?: string, timeout_ms?: number) {
  const source = `const masterReadonly = ${session.purpose === 'master_readonly'}\n` + guardSource
  const command = `"${session.environment?.kind === 'docker' ? 'node' : process.execPath}" -e "eval(Buffer.from('${Buffer.from(source).toString('base64')}','base64').toString())"`
  const lease = await acquireAgyRules(base, { ...nativeRuleIdentity(configuration, session), kind: 'chat_guard' }, {
    'guard.cjs': source, '.agents/hooks.json': JSON.stringify({ 'agents-single-chat': {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: 5 }] }],
    } }),
  }, signal, session)
  const directory = lease.directory
  try {
    await verifyAgyHooks({ binary, prefix, cwd: session.directory, environment: session.environment, configuration, signal, timeout_ms,
      guard: 'agents-single-chat', command, args: ['--add-dir', directory] })
    return lease
  } catch (error) { await lease.close(); throw error }
}
