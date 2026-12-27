import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { agyModelDecision, agyModelFailure, agyModelLogEvidence, agyProfileEvidence, agyStartupLogDisconnected, agyStartupProfile, isAgyConfigDisconnect } from '../src/executor/adapters/agy-startup-log.ts'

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

const agent = 'cluster-read-123456789abcdef012345678'
const created = request.replace('set_model', 'new')
const loaded = request.replace('set_model', 'load')
const ready = 'I1227 15:21:37.208438      613 server.go:1511] Creating new cascade trajectory (agentScript=true)'
const resumed = 'I1227 15:21:37.208438      613 session_handlers.go:826] Loading/Resuming session: same-id, cwd: synthetic'
const fallback = 'W1227 15:21:37.207938      613 session_handlers.go:158] Agent "' + agent + '" not found, falling back to default'
const unrelated = 'E1227 15:21:32.421069      613 launcher.go:291] Failed to resolve GeminiDir ".gemini": falling back to default'

it.each([
  ['valid new script', [created, unrelated, ready], undefined, 'confirmed'],
  ['dropped agent', [created, fallback, ready.replace('true', 'false')], undefined, 'fallback'],
  ['missing warning', [created, ready.replace('true', 'false')], undefined, 'fallback'],
  ['different handler', [created, ready.replace('613', '777')], undefined, 'unknown'],
  ['truncated', [created, unrelated], undefined, 'unknown'],
  ['duplicate setup', [created, ready, created], undefined, 'unknown'],
  ['previous turn', [created, ready, prompt], undefined, 'unknown'],
  ['restored binding', [loaded, resumed], 'same-id', 'confirmed'],
  ['different ID', [loaded, resumed], 'same', 'unknown'],
  ['new script instead of load', [loaded, ready], 'same-id', 'unknown'],
  ['restored fallback', [loaded, resumed, fallback], 'same-id', 'fallback'],
] as const)('verifies startup metadata for %s', (_label, rows, thread, expected) => {
  writeLog(rows.join('\r\n'))
  expect(agyProfileEvidence(rows.join('\n'), agent, thread)).toBe(expected)
  expect(agyStartupProfile(pid, startedAt, agent, thread, directory)).toBe(expected)
  expect(agyStartupProfile(pid + 1, startedAt, agent, thread, directory)).toBe('unknown')
})

it('never confirms a wrapped AGY session from an empty or over-limit stderr stream', () => {
  expect(agyProfileEvidence('', agent)).toBe('unknown')
  expect(agyProfileEvidence([created, ready, 'x'.repeat(256 * 1024)].join('\n'), agent)).toBe('unknown')
})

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

// Optional offline replay. Only explicitly supplied files are read, never copied or printed.
for (const [index, file] of (process.env.AGY_TEST_ACP_LOGS?.split(delimiter).filter(Boolean) ?? []).entries()) {
  it('recognizes a masked config disconnect in supplied ACP incident ' + (index + 1), () => {
    const evidence = agyModelLogEvidence(readFileSync(file, 'utf8'))
    expect(evidence).toBe('network')
    expect(agyModelDecision(agyModelFailure('invalid model'), evidence)).toBe('network')
    expect(agyModelDecision(agyModelFailure('Invalid params'), evidence)).toBe('network')
    expect(agyModelDecision(agyModelFailure('permission denied'), evidence)).toBe('permission')
  })
}

it.each([
  ['401 Unauthorized', 'authentication'], ['PERMISSION_DENIED', 'permission'], ['quota exceeded', 'quota'],
  ['429 Too Many Requests', 'rate_limit'], ['invalid model', 'model_rejected'],
] as const)('keeps a same-request %s despite another EOF line in either order', (reason, expected) => {
  const denied = failure.replace('EOF', reason)
  for (const lines of [[failure, denied], [denied, failure]]) {
    const evidence = agyModelLogEvidence([request, ...lines].join('\n'))
    expect(agyModelDecision('network', evidence)).toBe(expected)
  }
})

it('never authorizes a retry from arbitrary RPC data or contradictory native requests', () => {
  expect(agyModelFailure('invalid model', { message: 'loadCodeAssist: EOF' })).toBe('model_rejected')
  expect(agyModelDecision('network', agyModelLogEvidence(disconnected + '\n' + request))).toBe('unknown')
  expect(agyModelDecision('model_rejected', agyModelLogEvidence(disconnected.replace('613', '395')))).toBe('model_rejected')
})
