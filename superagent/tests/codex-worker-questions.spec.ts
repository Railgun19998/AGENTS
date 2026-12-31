import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const workspaces: string[] = []
afterEach(() => { for (const path of workspaces.splice(0)) rmSync(path, { recursive: true, force: true }) })

async function run(scenario: string, answer: NativeSession['request']) {
  const directory = mkdtempSync(join(tmpdir(), 'worker-questions-'))
  workspaces.push(directory)
  const adapter = new CodexReasoner({ binary: process.execPath,
    prefix: [resolve('tests/fixtures/codex-worker-questions.mjs'), scenario], timeout_ms: 5000,
    steer_timeout_ms: scenario === 'late' ? 10 : undefined })
  const request = vi.fn(answer), event = vi.fn(), on_progress = vi.fn(), ask_user = vi.fn()
  const result = await adapter.run('executor', '原工作项', {}, new AbortController().signal, {
    runtime: { version: 0, path: '', model: '', api_key_env: '' }, on_progress, ask_user,
    agent: { id: 'executor', role: 'executor', version: 0, name: '执行', description: '', runtime: 'codex_app_server',
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] },
  }, { directory, formal_worker: true, read_only: true, resourceBoundary: 'workspace', resourcePaths: [],
    permission_mode: 'auto', network_access: false, event, request, peer_answer: scenario === 'peer' || undefined })
  expect(ask_user).not.toHaveBeenCalled()
  expect(result.output).toEqual({ state: 'blocked', summary: '写入范围未改变。' })
  const protocol = readFileSync(join(directory, 'protocol.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(protocol.filter(m => m.method === 'turn/start')).toHaveLength(1)
  expect(protocol.some(m => m.result?.decision || m.result?.permissions)).toBe(false)
  return { request, event, on_progress, steers: protocol.filter(m => m.method === 'turn/steer') }
}
const reply = async () => ({ answers: { q1: { answers: ['暂不添加'] } } })

it.each(['denied', 'timedOut', 'aborted'])('labels a closed Codex review as a runtime outcome (%s)', async verdict => {
  const h = await run('review-' + verdict, reply)
  expect(h.request).not.toHaveBeenCalled()
  expect(h.steers).toHaveLength(0)
  expect(h.on_progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expect.stringMatching(/原生自动审查.*未记录用户拒绝/) }))
  expect(JSON.stringify(h.on_progress.mock.calls)).not.toMatch(/private-command|private-reason/)
})

it('relays a worker message once to the owner and steers only its active turn while tools continue', async () => {
  const h = await run('accepted', reply)
  expect(h.request).toHaveBeenCalledExactlyOnceWith('item/tool/requestUserInput', {
    source: 'codex_agent_message', owner_required: true, item_id: 'choice',
    questions: [{ id: 'q1', question: '如何处理项目外的目录？', options: [{ label: '请求添加' }, { label: '暂不添加' }] }],
  }, expect.any(AbortSignal))
  expect(h.event).toHaveBeenCalledWith('item/completed', expect.objectContaining({
    item: expect.objectContaining({ id: 'tool', status: 'completed' }),
  }), 'worker-thread')
  expect(h.steers).toMatchObject([{ params: { threadId: 'worker-thread', expectedTurnId: 'worker-turn',
    input: [{ type: 'text', text: expect.stringContaining('不能作为操作批准') }] } }])
  const text = h.steers[0].params.input[0].text
  expect(text).toContain('暂不添加')
  expect(text).not.toContain('原工作项')
  expect(h.on_progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expect.stringContaining('已接收补充答复') }))
})
it.each(['lost', 'mismatch', 'rejected'])('does not replay or confirm a %s clarification receipt', async scenario => {
  const h = await run(scenario, reply)
  expect(h.steers).toHaveLength(1)
  expect(h.on_progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: expect.stringContaining('未自动重发') }))
})
it('keeps a late matching acknowledgement separate from a timeout without sending twice', async () => {
  const h = await run('late', reply)
  expect(h.steers).toHaveLength(1)
  expect(h.on_progress.mock.calls.map(([update]) => update)).toMatchObject([
    { kind: 'native_message', text: expect.stringContaining('接收情况未知') },
    { kind: 'native_message', text: expect.stringContaining('已接收补充答复') },
  ])
})
it.each(['cancel', 'invalid', 'expired'])('never infers an answer for %s', async scenario => {
  const h = await run(scenario, async () => scenario === 'expired' ? new Promise(() => {})
    : { answers: scenario === 'cancel' ? {} : { unknown: { answers: ['同意'] } } })
  expect(h.request).toHaveBeenCalledTimes(1)
  expect(h.request.mock.calls[0]?.[2]?.aborted).toBe(true)
  expect(h.steers).toHaveLength(0)
  expect(h.on_progress).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('未发送') }))
})
it.each(['ignored', 'peer'])('never infers owner questions from stale, malformed, text or peer data (%s)', async scenario => {
  const h = await run(scenario, reply)
  expect(h.request).not.toHaveBeenCalled()
  expect(h.steers).toHaveLength(0)
})
it('preserves a real native question RPC and suppresses a repeated item notification', async () => {
  const h = await run('rpc', async () => ({ answers: { real: { answers: ['原生回答'] } } }))
  expect(h.request).toHaveBeenCalledExactlyOnceWith('item/tool/requestUserInput', expect.objectContaining({ native_request_id: '731' }))
  expect(h.steers).toHaveLength(0)
})
