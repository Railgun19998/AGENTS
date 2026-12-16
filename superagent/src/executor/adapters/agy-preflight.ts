/** Only metadata commands run here. Never retry ACP, prompts or actions. */
import { channel } from 'node:diagnostics_channel'
import { statSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import type { ProjectEnvironment } from '../../cluster/model.ts'
import type { ReasoningConfiguration } from '../../cluster/configuration-model.ts'
import { runtimeEnvironment } from '../../cluster/network.ts'
import { reportProgress } from '../../cluster/progress-broadcast.ts'
import { spawnEnvironment } from './environment-process.ts'
import { stopOwnedProcess } from './native-session.ts'

const preflight = channel('agents.agy.preflight')
const verifiedVersions = new Map<string, string>()
interface Check {
  binary: string; prefix: string[]; cwd: string; environment?: ProjectEnvironment
  configuration?: ReasoningConfiguration; signal: AbortSignal; timeout_ms?: number
  guard: 'cluster-text-guard' | 'agents-single-chat'; command: string; args: string[]
}
function identity(check: Check) {
  if (check.prefix.length || !isAbsolute(check.binary) || check.environment && check.environment.kind !== 'local') return
  try {
    const path = realpathSync(check.binary), s = statSync(path, { bigint: true })
    if (s.isFile()) return [path, s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('|')
  } catch { /* Unresolved commands never reuse a version. */ }
}
async function capture(check: Check, args: string[], timeout: number) {
  const child = spawnEnvironment(check.binary, [...check.prefix, ...args], {
    cwd: check.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: runtimeEnvironment(check.configuration?.proxy),
  }, check.environment)
  const closed = new Promise<number | null>(resolve => child.once('close', resolve))
  let timeoutHit = false, overflow = false, failed = false, size = 0, stdout = '', stderr = ''
  let stopping: Promise<void> | undefined
  const stop = () => { stopping ??= stopOwnedProcess(child) }
  child.once('error', () => { failed = true })
  child.stdin.on('error', () => {}); child.stdin.end()
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (s: string) => {
    if ((size += Buffer.byteLength(s)) > 256 * 1024) { overflow = true; stop(); return }
    if (stream === child.stdout) stdout += s
    else stderr += s
  })
  const timer = setTimeout(() => { timeoutHit = true; stop() }, timeout)
  check.signal.addEventListener('abort', stop, { once: true })
  if (check.signal.aborted) stop()
  try {
    const code = await closed
    // Only fixed classifications leave this scope. Neither CLI output nor arguments enter diagnostics.
    const diagnostic = stderr + '\n' + stdout
    const reason = timeoutHit ? '检查超时' : failed ? 'CLI 启动失败' : overflow ? '输出超过限制' : code === 0 ? ''
      : /\b(?:EOF|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ENOTFOUND)\b|TLS handshake timeout|connection reset|network is unreachable/i.test(diagnostic) ? '网络连接异常'
      : /authenticat|eligibility check|unauthorized|not logged in|sign in required/i.test(diagnostic) ? '认证或资格检查失败' : 'CLI 异常退出'
    return { code, stdout, reason }
  } finally {
    clearTimeout(timer); check.signal.removeEventListener('abort', stop)
    await (stopping ?? stopOwnedProcess(child))
  }
}

export async function verifyAgyHooks(check: Check) {
  const start = performance.now(), deadline = start + Math.min(90000, check.timeout_ms ?? 90000)
  const history: string[] = []
  const notify = (text: string) => reportProgress(check.configuration, { kind: 'progress', text, state: 'completed' })
  const timer = setTimeout(() => notify('AGY 正在检查启动与工具策略，尚未发送本轮内容。'), 10000)
  const fail = (reason: string): never => {
    const label = check.guard === 'cluster-text-guard' ? 'AGY 文本策略检查失败' : 'AGY 单 Agent 钩子未确认启用'
    throw new Error(label + '，未发送用户目标。' + reason + '（' + history.join('，') + '）')
  }
  const run = async (stage: string, args: string[], limit: number) => {
    for (let i = 1; ; i++) {
      check.signal.throwIfAborted()
      const before = performance.now(), budget = Math.min(limit, Math.floor(deadline - before))
      if (budget <= 0) return fail('预检总时限已到')
      const result = await capture(check, args, budget).catch(() => ({ code: null, stdout: '', reason: 'CLI 启动失败' }))
      check.signal.throwIfAborted()
      const ms = Math.round(performance.now() - before)
      if (preflight.hasSubscribers) preflight.publish({ guard: check.guard, stage, attempt: i, ms, exit_code: result.code, reason: result.reason })
      history.push(stage + '#' + i + ' ' + ms + 'ms 退出码 ' + (result.code ?? '未知') + ' ' + result.reason)
      if (performance.now() >= deadline) return fail('预检总时限已到')
      if (!result.reason) return result.stdout
      if (stage !== '/hooks' || i !== 1 || result.reason !== '网络连接异常' || deadline - performance.now() < 1000) return fail(result.reason)
      notify('AGY 预检遇到网络错误，正在重试一次，本轮内容尚未发送。')
      await delay(500, undefined, { signal: check.signal })
    }
  }
  try {
    const key = identity(check)
    if (check.guard === 'cluster-text-guard') {
      if (!key || !verifiedVersions.has(key)) {
        const version = await run('版本', ['--version'], 5000), m = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version)
        if (!m || !(+m[1]! > 1 || +m[1]! === 1 && (+m[2]! > 5 || +m[2]! === 5 && +m[3]! >= 20))) fail('需要 CLI 1.5.20 或更新版本')
        if (key && identity(check) === key) {
          if (verifiedVersions.size >= 32) verifiedVersions.clear()
          verifiedVersions.set(key, m![0])
        }
      } else history.push('版本缓存命中')
    }
    const stdout = await run('/hooks', [...check.args, '--print', '/hooks'], 45000)
    const matches = stdout.split(/\r?\n/).filter(line => line.startsWith(check.guard + '\t'))
    if (!matches.some(line => line.startsWith(check.guard + '\tenabled\t'))) fail('钩子缺失或未启用')
    if (matches.length !== 1 || matches[0] !== check.guard + '\tenabled\tPreToolUse\t*\tcommand\t' + check.command) fail('钩子内容不一致')
    if (key && identity(check) !== key) fail('检查期间 CLI 文件发生变化')
  } finally { clearTimeout(timer) }
}
