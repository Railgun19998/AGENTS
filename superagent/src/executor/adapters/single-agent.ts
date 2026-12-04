/** Single-agent chat keeps native tools, but never authorizes delegation. */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { spawnEnvironment } from './environment-process.ts'
import { containerCommand } from './container-command.ts'
import { stopOwnedProcess, type NativeSession } from './native-session.ts'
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
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** Add a private workspace containing only our hook; never overwrite project/global customizations. */
export async function agyChatGuard(session: NativeSession, binary: string, prefix: string[],
  configuration: ReasoningConfiguration | undefined, signal: AbortSignal): Promise<string> {
  const source = `const masterReadonly = ${session.purpose === 'master_readonly'}\n` + guardSource
  let directory: string, command: string
  if (session.environment?.kind === 'docker') {
    const setup = `const fs=require('node:fs'),p=require('node:path');const d=fs.mkdtempSync('/tmp/agents-chat-guard-');fs.mkdirSync(p.join(d,'.agents'));fs.writeFileSync(p.join(d,'guard.cjs'),${JSON.stringify(source)});const command='node '+p.join(d,'guard.cjs');fs.writeFileSync(p.join(d,'.agents/hooks.json'),JSON.stringify({'agents-single-chat':{PreToolUse:[{matcher:'*',hooks:[{type:'command',command,timeout:5}]}]}}));process.stdout.write(d)`
    const value = await containerCommand(session, `node -e ${quote(setup)}`, 15000, signal)
    if (value.exitCode !== 0 || !/^\/tmp\/agents-chat-guard-[A-Za-z0-9]+$/.test(value.stdout)) throw new Error('AGY 单 Agent 策略准备失败，未发送用户目标。')
    directory = value.stdout; command = `node ${directory}/guard.cjs`
  } else {
    const base = resolve('.local-cluster/chat-guards'); mkdirSync(base, { recursive: true })
    directory = mkdtempSync(resolve(base, 'agy-')); mkdirSync(resolve(directory, '.agents'))
    const script = resolve(directory, 'guard.cjs'); writeFileSync(script, source)
    command = `"${process.execPath}" "${script}"`
    writeFileSync(resolve(directory, '.agents/hooks.json'), JSON.stringify({ 'agents-single-chat': {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: 5 }] }],
    } }))
  }
  const child = spawnEnvironment(binary, [...prefix, '--add-dir', directory, '--print', '/hooks'], {
    cwd: session.directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: runtimeEnvironment(configuration?.proxy),
  }, session.environment)
  let verified = false
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => { if (line === `agents-single-chat\tenabled\tPreToolUse\t*\tcommand\t${command}`) verified = true })
  child.stdin.on('error', () => {}); child.stdin.end(); child.stderr.resume()
  const stop = () => { void stopOwnedProcess(child) }
  const timer = setTimeout(stop, 15000); signal.addEventListener('abort', stop, { once: true }); if (signal.aborted) stop()
  try {
    const code = await new Promise<number | null>((yes, no) => { child.once('close', yes); child.once('error', no) })
    signal.throwIfAborted()
    if (code !== 0 || !verified) throw new Error('AGY 单 Agent 钩子未确认启用，未发送用户目标。')
    return directory
  } finally { clearTimeout(timer); signal.removeEventListener('abort', stop); lines.close(); await stopOwnedProcess(child) }
}
