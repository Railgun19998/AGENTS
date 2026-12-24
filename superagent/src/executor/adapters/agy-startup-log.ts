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
export function agyStartupLogDisconnected(pid: number | undefined, startedAt: number,
  directory = join((process.platform === 'win32' && process.env.USERPROFILE) || homedir(), '.gemini', 'antigravity-cli', 'log')): boolean {
  if (!pid || !Number.isSafeInteger(pid) || pid < 1 || !Number.isSafeInteger(startedAt) || startedAt <= 0) return false
  try {
    // The CLI names its log in local time, rounded down to seconds, just after spawn.
    const end = Math.min(Date.now(), startedAt + 5000)
    for (let time = Math.floor(startedAt / 1000) * 1000; time <= end; time += 1000) {
      const file = join(directory, logName(time, pid))
      const entry = lstatSync(file, { throwIfNoEntry: false })
      if (!entry) continue
      // Allow a few Windows clock ticks of skew, but never accept a stale PID's file.
      if (!entry.isFile() || entry.nlink !== 1 || entry.mtimeMs < startedAt - 50 || entry.birthtimeMs < startedAt - 50) return false
      const fd = openSync(file, 'r')
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size > 256 * 1024) return false
        const buffer = Buffer.alloc(stat.size)
        return readSync(fd, buffer, 0, stat.size, 0) === stat.size && failedModelRequest(buffer.toString('utf8'))
      } finally { closeSync(fd) }
    }
  } catch { /* Missing or inaccessible logs provide no evidence for a retry. */ }
  return false
}
