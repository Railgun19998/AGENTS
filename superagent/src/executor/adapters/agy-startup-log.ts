import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function isAgyConfigDisconnect(text: string): boolean {
  return /\bloadCodeAssist\b[^\r\n]{0,100}(?:\b(?:EOF|ECONNRESET|ETIMEDOUT)\b|bad record mac|TLS handshake timeout|connection reset)/i.test(text)
}

function logName(time: number, pid: number): string {
  const d = new Date(time)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `acp-server-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pid}.log`
}

// Other goroutines may be refreshing the same cache while a genuinely invalid model is rejected.
function failedModelRequest(log: string): boolean {
  if (log.includes('ACP Request received: session/prompt')) return false
  let handler: string | undefined, disconnected = false
  for (const line of log.split(/\r?\n/)) {
    const entry = /^[IEW]\d{4} \d\d:\d\d:\d\d\.\d+\s+(\d+)\s+server\.go:\d+\] (.*)$/.exec(line)
    if (!entry) continue
    const message = entry[2]!
    if (message.startsWith('ACP Request received: ')) {
      if (handler) return false // A second request would make this evidence ambiguous.
      if (message === 'ACP Request received: session/set_model') handler = entry[1]
    } else if (handler && handler === entry[1] && message.startsWith('failed to get model config:')) {
      disconnected = isAgyConfigDisconnect(message)
    }
  }
  return disconnected
}

/** Local ACP only. No directory scan, no persisted log content, and no fallback to another PID. */
function startupLog(pid: number | undefined, startedAt: number,
  directory = join((process.platform === 'win32' && process.env.USERPROFILE) || homedir(), '.gemini', 'antigravity-cli', 'log')) {
  if (!pid || !Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(startedAt) || startedAt <= 0) return
  try {
    // The CLI names its log in local time, rounded down to seconds, just after spawn.
    const end = Math.min(Date.now(), startedAt + 5000)
    for (let time = Math.floor(startedAt / 1000) * 1000; time <= end; time += 1000) {
      const file = join(directory, logName(time, pid))
      const entry = lstatSync(file, { throwIfNoEntry: false })
      if (!entry) continue
      // Allow a few Windows clock ticks of skew, but never accept a stale PID's file.
      if (!entry.isFile() || entry.nlink !== 1 || entry.mtimeMs < startedAt - 50 || entry.birthtimeMs < startedAt - 50) return
      const fd = openSync(file, 'r')
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size > 256 * 1024) return
        const buffer = Buffer.alloc(stat.size)
        return readSync(fd, buffer, 0, stat.size, 0) === stat.size ? buffer.toString('utf8') : undefined
      } finally { closeSync(fd) }
    }
  } catch { /* Missing or inaccessible logs provide no evidence for a retry. */ }
}

export function agyStartupLogDisconnected(pid: number | undefined, startedAt: number, directory?: string): boolean {
  const log = startupLog(pid, startedAt, directory)
  return !!log && failedModelRequest(log)
}

export function agyProfileFallback(text: string, profile: string) {
  return text.includes('Agent "' + profile + '" not found, falling back to default')
}

// ACP 1.6.4 can return a successful session/new even when it silently discarded the
// selected agent. Only the creating request's handler can confirm the script. A load
// restores the existing agent instead, so it needs a previously verified host binding.
export function agyStartupProfile(pid: number | undefined, startedAt: number, profile: string,
  resumedThread?: string, directory?: string): 'confirmed' | 'fallback' | 'unknown' {
  const log = startupLog(pid, startedAt, directory)
  return agyProfileEvidence(log, profile, resumedThread)
}

export function agyProfileEvidence(log: string | undefined, profile: string, resumedThread?: string): 'confirmed' | 'fallback' | 'unknown' {
  if (!log || log.length > 256 * 1024) return 'unknown'
  if (agyProfileFallback(log, profile)) return 'fallback'
  const expected = resumedThread ? 'session/load' : 'session/new'
  let handler: string | undefined, confirmed = false
  for (const line of log.split(/\r?\n/)) {
    const entry = /^[IEW]\d{4} \d\d:\d\d:\d\d\.\d+\s+(\d+)\s+(server|session_handlers)\.go:\d+\] (.*)$/.exec(line)
    if (!entry) continue
    const [, id, file, message] = entry
    if (file === 'server' && message!.startsWith('ACP Request received: session/')) {
      if (handler || message !== 'ACP Request received: ' + expected) return 'unknown'
      handler = id
    } else if (handler && id === handler) {
      if (file === 'server' && message!.startsWith('Creating new cascade trajectory (agentScript=')) {
        if (message !== 'Creating new cascade trajectory (agentScript=true)') return 'fallback'
        if (resumedThread || confirmed) return 'unknown'
        confirmed = true
      } else if (file === 'session_handlers' && message!.startsWith('Loading/Resuming session: ')) {
        if (!resumedThread || confirmed || !message!.startsWith('Loading/Resuming session: ' + resumedThread + ', cwd: ')) return 'unknown'
        confirmed = true
      }
    }
  }
  return confirmed ? 'confirmed' : 'unknown'
}
