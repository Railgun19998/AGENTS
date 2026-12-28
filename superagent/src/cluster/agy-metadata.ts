/** Read metadata from the configured official CLI; no model prompts or credential-file access. */
import { execFile } from 'node:child_process'
import { promisify, stripVTControlCharacters } from 'node:util'
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { spawn } from 'node-pty'
import { runtimeEnvironment } from './network.ts'
import type { ProxySettings } from './configuration-model.ts'

const execute = promisify(execFile)
/** Public status classification, without forwarding native diagnostics or authentication secrets. */
export class AgyMetadataError extends Error {
  constructor(readonly status: 'logged_out' | 'unsupported' | 'unavailable', message: string,
    readonly reason?: 'timeout' | 'network' | 'rate_limited') { super(message) }
}
type Options = { prefix?: string[]; directory?: string; timeout_ms?: number }
const directoryFor = (options: Options) => {
  const directory = resolve(options.directory ?? '.local-cluster/metadata/agy')
  mkdirSync(directory, { recursive: true }); return directory
}

/** Only native, zero-turn command envelopes are accepted, never a model-generated answer. */
export function agyCommandData(value: any, command: 'usage' | 'credits'): any {
  if (value?.status !== 'SUCCESS' || value.conversation_id !== '' || value.num_turns !== 0
    || value.usage?.total_tokens !== 0 || value.command?.name !== command || !value.command.data || typeof value.command.data !== 'object')
    throw new Error('AGY 未返回原生元数据。')
  return value.command.data
}
export async function agyMetadataCommand(binary: string, command: 'usage' | 'credits', proxy: ProxySettings, options: Options = {}): Promise<any> {
  const read = await agyMetadataReader(binary, proxy, options)
  return read(command)
}

/** Verify the configured CLI once per refresh, before starting any metadata commands. */
export async function agyMetadataReader(binary: string, proxy: ProxySettings, options: Options = {}) {
  const config = { windowsHide: true, timeout: options.timeout_ms ?? 20000, maxBuffer: 1024 * 1024, cwd: directoryFor(options), env: runtimeEnvironment(proxy) }
  const { stdout: version } = await execute(binary, [...options.prefix ?? [], '--version'], config)
  const match = /^(\d+)\.(\d+)\.(\d+)\s*$/.exec(version.trim())
  // 1.5.20 is the locally verified baseline for structured native command output.
  if (!match || !(Number(match[1]) > 1 || Number(match[1]) === 1 && (Number(match[2]) > 5 || Number(match[2]) === 5 && Number(match[3]) >= 20)))
    throw new AgyMetadataError('unsupported', 'AGY 元数据读取需要 CLI 1.5.20 或更新版本。')
  return async (command: 'usage' | 'credits') => {
    try {
      const { stdout } = await execute(binary, [...options.prefix ?? [], '--print', `/${command}`, '--output-format', 'json', '--settings', JSON.stringify({ disableSlashCommands: false })], config)
      return agyCommandData(JSON.parse(stdout), command)
    } catch (error) {
      const diagnostic = `${(error as { stdout?: string }).stdout ?? ''}\n${(error as { stderr?: string }).stderr ?? ''}`
      if (/authentication required|not signed in|not logged in/i.test(diagnostic)) throw new AgyMetadataError('logged_out', '当前 Antigravity CLI 未登录账号，请先在终端登录。')
      if (/resource.?exhausted|rate limit exceeded|too many requests|HTTP 429/i.test(diagnostic))
        throw new AgyMetadataError('unavailable', 'Antigravity 查询受到限流。', 'rate_limited')
      if ((error as { killed?: boolean }).killed || /\b(?:ETIMEDOUT|i\/o timeout|deadline exceeded)\b/i.test(diagnostic))
        throw new AgyMetadataError('unavailable', 'Antigravity 查询超时。', 'timeout')
      if (/\b(?:ECONNRESET|ECONNREFUSED|EAI_AGAIN|connection reset by peer|network is unreachable)\b/i.test(diagnostic))
        throw new AgyMetadataError('unavailable', 'Antigravity 网络连接失败。', 'network')
      throw error
    }
  }
}

/** The CLI redraws its banner asynchronously; recognize its public account fields only. */
export function agyBannerAccount(output: string): { email?: string; plan?: string } {
  const text = stripVTControlCharacters(output)
  if (!/Antigravity CLI \d+\.\d+\.\d+/.test(text)) return {}
  const email = /\b[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.exec(text)?.[0]
  // Tier updates can be emitted separately from the initial email line. Model efforts are not plans.
  const plan = /\((Google AI [\w .-]{1,60}|Gemini Enterprise[\w .-]{0,60}|Free)\)/.exec(text)?.[1]
  return { ...(email && email.length <= 254 ? { email } : {}), ...(plan ? { plan } : {}) }
}

/** Inspect a fresh, hidden terminal owned by this call; send no prompt and always close it. */
export async function agyAccountBanner(binary: string, proxy: ProxySettings, options: Options = {}): Promise<{ email?: string; plan?: string }> {
  const directory = directoryFor(options)
  const child = spawn(binary, [...options.prefix ?? [], '--settings', JSON.stringify({ trustedWorkspaces: [directory], agentMode: '', toolPermission: 'strict',
    title: { enabled: false }, statusLine: { enabled: false }, notifications: false })],
  { cwd: directory, env: runtimeEnvironment(proxy), cols: 160, rows: 40, useConpty: true })
  let output = '', finish!: () => void
  const done = new Promise<void>(yes => { finish = yes })
  const data = child.onData(chunk => {
    output += chunk
    if (output.length > 256 * 1024) { finish(); return }
    if (chunk.includes('\x1b[6n')) child.write('\x1b[1;1R')
    if (chunk.includes('\x1b[c')) child.write('\x1b[?1;2c')
    const account = agyBannerAccount(output)
    if (account.email && account.plan) finish()
    // Do not interact with a login prompt or launch a browser from the collector.
    if (/not signed in|select login method|sign in to continue/i.test(stripVTControlCharacters(output))) finish()
  })
  const exited = child.onExit(() => finish()), timer = setTimeout(() => finish(), options.timeout_ms ?? 15000)
  try { await done; return agyBannerAccount(output) }
  finally { clearTimeout(timer); data.dispose(); exited.dispose(); child.kill() }
}
