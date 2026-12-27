import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import type { SteeringDelivery } from '../src/executor/adapters/codex-reasoner.ts'

function scenario(name: string) {
  const options = { binary: process.execPath, prefix: [resolve('tests/fixtures/claude-guided-results.mjs'), name],
    timeout_ms: 4000, steering_timeout_ms: 200 }
  const adapter = new NativeCli('claude_cli', options)
  const results: Record<string, unknown>[] = [], requests: string[] = [], receipts: Promise<SteeringDelivery>[] = []
  const running = adapter.run('analyst', 'original', {}, new AbortController().signal, undefined, {
    directory: resolve('.'), permission_mode: 'ask', read_only: false, network_access: true,
    event(type, data) { if (type === 'native.result') results.push(data) },
    async request(method) {
      requests.push(method)
      if (method === 'item/tool/requestUserInput') return { answers: { '0': { answers: ['First'] } } }
      if (name === 'approval-overlap') await new Promise(resolve => setTimeout(resolve, 320))
      return { decision: 'accept' }
    },
  }, turn => {
    if (!turn) return
    receipts.push(turn.steer('private guidance'))
    if (name === 'merged') receipts.push(turn.steer('second message'))
  })
  return { running, results, requests, receipts }
}

it.each(['controls', 'legacy-controls', 'approval-overlap'])('keeps the original Claude connection through approval and a question after a result (%s)', async name => {
  const h = scenario(name)
  await expect(h.running).resolves.toMatchObject({ output: { summary: 'original' }, turn_id: 'guided-session:out-1' })
  expect(h.requests).toEqual(['item/commandExecution/requestApproval', 'item/tool/requestUserInput'])
  await expect((await h.receipts[0]!).confirmation).resolves.toMatchObject({ state: 'delivered' })
  expect(h.results).toHaveLength(2)
})

it.each([
  ['separate', ['primary', 'guidance']], ['single-field', ['primary', 'guidance']],
  ['guidance-first', ['guidance', 'primary']], ['legacy', ['unknown', 'unknown']],
] as const)('records each Claude result and protects the primary report (%s)', async (name, attribution) => {
  const h = scenario(name)
  await expect(h.running).resolves.toMatchObject({ output: { summary: 'original' },
    turn_id: 'guided-session:out-' + (name === 'guidance-first' ? 2 : 1) })
  expect(h.results.map(item => item.attribution)).toEqual(attribution)
  expect(h.results.map(item => item.sequence)).toEqual([1, 2])
  expect(JSON.stringify(h.results)).not.toMatch(/private|supplement|original/)
})

it('matches a merged Claude report to all original UUIDs even without a separate replay event', async () => {
  const h = scenario('merged')
  await expect(h.running).resolves.toMatchObject({ output: { summary: 'combined' } })
  expect(h.results).toMatchObject([{ attribution: 'combined', pending_guidance: 0 }])
  expect(h.receipts).toHaveLength(2)
  for (const receipt of h.receipts)
    await expect((await receipt).confirmation).resolves.toMatchObject({ state: 'delivered' })
})

it.each(['active', 'queued'])('keeps Claude work alive past the receipt deadline and recognizes delayed acknowledgments (%s)', async name => {
  const h = scenario(name)
  await expect(h.running).resolves.toMatchObject({ output: { summary: 'original' } })
  const receipt = await h.receipts[0]!
  await expect(receipt.confirmation).resolves.toMatchObject({ state: 'unknown', timed_out_at: expect.any(String) })
  await expect(receipt.late_confirmation).resolves.toMatchObject({ state: 'delivered' })
  expect(h.requests).toEqual(['item/commandExecution/requestApproval', 'item/tool/requestUserInput'])
  expect(h.results.map(item => item.pending_guidance)).toEqual([1, 0])
})

it('preserves a valid Claude report without inventing either a replay or a late receipt', async () => {
  const h = scenario('lost')
  await expect(h.running).resolves.toMatchObject({ output: { summary: 'original' } })
  const receipt = await h.receipts[0]!
  await expect(receipt.confirmation).resolves.toMatchObject({ state: 'unknown', timed_out_at: expect.any(String) })
  await expect(receipt.late_confirmation).resolves.toBeUndefined()
})

it.each(['legacy-intermediate', 'mixed'])('prefers a validated primary Claude report over an unbound interim response (%s)', async name => {
  const h = scenario(name)
  await expect(h.running).resolves.toMatchObject({ output: { summary: 'original' }, turn_id: 'guided-session:out-2' })
  expect(h.results[0]?.attribution).toBe('unknown')
})

it('does not ask a format correction to turn an unbound plain Claude reply into task completion', async () => {
  await expect(scenario('legacy-intermediate-only').running).rejects.toThrow(/原任务缺少最终结果/)
})

it.each(['unrelated', 'conflict', 'duplicate', 'no-original'])('rejects an invalid or incomplete Claude result sequence (%s)', async name => {
  await expect(scenario(name).running).rejects.toThrow(/原生|Claude/)
})

it('records a later error separately without copying native diagnostics or claiming success', async () => {
  const h = scenario('late-error')
  await expect(h.running).rejects.toThrow(/原生 CLI 未成功结束/)
  expect(h.results).toMatchObject([{ status: 'success', attribution: 'primary' }, { status: 'failed', attribution: 'guidance' }])
  expect(JSON.stringify(h.results)).not.toContain('private')
})

it('does not discard later permission denials while protecting the primary Claude result', async () => {
  const h = scenario('denied')
  await expect(h.running).resolves.toMatchObject({ turn_id: 'guided-session:out-1', native_output: false, output: { state: 'blocked' } })
})
