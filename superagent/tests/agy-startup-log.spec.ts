import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { agyStartupLogDisconnected, isAgyConfigDisconnect } from '../src/executor/adapters/agy-startup-log.ts'

const request = 'I1223 22:44:07.432890     613 server.go:239] ACP Request received: session/set_model'
const failure = 'E1223 22:44:07.432890     613 server.go:886] failed to get model config: failed to get load code assist response: Post "https://private.invalid/v1internal:loadCodeAssist": EOF'
const prompt = request.replace('set_model', 'prompt')
const disconnected = [request, failure].join('\r\n')
const pid = 55744
let directory: string, startedAt: number

beforeEach(() => {
  const base = resolve('.cache/agy-startup-log-tests')
  mkdirSync(base, { recursive: true })
  directory = mkdtempSync(join(base, 'run-'))
  startedAt = Date.now() - 1200
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

function writeLog(content: string, child = pid, time = startedAt) {
  const local = new Date(time - new Date(time).getTimezoneOffset() * 60_000)
  const stamp = local.toISOString().slice(0, 19).replace('T', '_').replace(/[-:]/g, '')
  const file = join(directory, `acp-server-${stamp}-${child}.log`)
  writeFileSync(file, content)
  return file
}

it('accepts a model config EOF in the exact child and request, including a spawn across a second boundary', () => {
  writeLog([request.replace('set_model', 'new'), request, failure.replace('613', '479'), failure].join('\r\n'), pid, startedAt + 1000)
  expect(agyStartupLogDisconnected(pid, startedAt, directory)).toBe(true)
})

it('rejects other children, old logs with reused PIDs, missing logs and stale file timestamps', () => {
  writeLog(disconnected, pid + 1)
  writeLog(disconnected, pid, startedAt - 60_000)
  expect(agyStartupLogDisconnected(pid, startedAt, directory)).toBe(false)
  expect(agyStartupLogDisconnected(undefined, startedAt, directory)).toBe(false)
  const stale = new Date(startedAt - 60_000)
  utimesSync(writeLog(disconnected), stale, stale)
  expect(agyStartupLogDisconnected(pid, startedAt, directory)).toBe(false)
})

it.each([
  ['background goroutine', request + '\n' + failure.replace('613', '479')],
  ['unrelated endpoint', disconnected.replace('loadCodeAssist', 'userinfo')],
  ['prior cache failure', failure + '\n' + request],
  ['normal invalid model', disconnected.replace('EOF', 'invalid model')],
  ['different request', disconnected.replace('set_model', 'set_mode')],
  ['earlier prompt', prompt + '\n' + disconnected],
  ['later prompt', disconnected + '\n' + prompt],
  ['ambiguous repeated request', disconnected + '\n' + request],
  ['oversized log', disconnected + '\n' + 'x'.repeat(256 * 1024)],
])('ignores %s', (_label, content) => {
  writeLog(content)
  expect(agyStartupLogDisconnected(pid, startedAt, directory)).toBe(false)
})

it('requires a bounded same-line disconnect signature for stderr and RPC errors', () => {
  for (const error of ['EOF', 'ECONNRESET', 'ETIMEDOUT', 'bad record mac', 'TLS handshake timeout', 'connection reset'])
    expect(isAgyConfigDisconnect('loadCodeAssist: ' + error)).toBe(true)
  for (const error of ['-32602', 'EOF', 'preloadCodeAssist: EOF', 'loadCodeAssist: unknown model', 'loadCodeAssist\nunrelated EOF', 'loadCodeAssist' + ' '.repeat(110) + 'EOF'])
    expect(isAgyConfigDisconnect(error)).toBe(false)
})
