import { expect, it } from 'vitest'
import { resolve } from 'node:path'
import { codexModels, codexMetadata } from '../src/executor/adapters/codex-models.ts'
const read = (scenario: string, timeout_ms = 5000) => codexModels(process.execPath, undefined,
  { prefix: [resolve('tests/fixtures/codex-model-server.mjs'), scenario], timeout_ms })
it.each(['normal', 'configured'])('reads all native pages, filters hidden rows and resolves the %s default without inference', async scenario => {
  expect(await read(scenario)).toEqual({ models: [
    { id: 'native', label: 'Native', reasoning_efforts: [{ id: 'low', label: 'Fast' }, { id: 'high', label: 'Thorough' }], default_reasoning_effort: 'high', reasoning_status: 'supported' },
    { id: 'chosen', label: 'Chosen', reasoning_efforts: [{ id: 'ultra', label: 'Extended' }], default_reasoning_effort: 'ultra', reasoning_status: 'supported' }],
    default_model: scenario === 'configured' ? 'chosen' : 'native', default_reasoning_effort: scenario === 'configured' ? 'ultra' : '' })
})
it('resolves Fast from native tier ids, independently of model defaults and reasoning labels', async () => {
  const catalog = await read('speed')
  expect(catalog.default_service_tier).toBe('priority')
  expect(catalog.models[0]?.default_service_tier).toBe('default')
  expect(catalog.models.map(item => item.fast_mode)).toEqual([true, true, false, false])
  expect((await read('normal')).models[0]?.fast_mode).toBeUndefined()
  expect((await read('disabled')).models.every(item => item.fast_mode === false)).toBe(true)
})
it.each(['broken', 'permission', 'loop', 'hang'])('terminates a %s metadata child without accepting tools', async scenario => {
  await expect(read(scenario, 1200)).rejects.toThrow()
})
it('reads account identity and quotas with no login refresh, model thread or inference', async () => {
  const result = await codexMetadata(process.execPath, undefined, async rpc => ({ account: await rpc('account/read', { refreshToken: false }), usage: await rpc('account/rateLimits/read', {}) }),
    { prefix: [resolve('tests/fixtures/codex-model-server.mjs'), 'normal'], timeout_ms: 5000 })
  expect(result.account.account.email).toBe('fixture@example.com')
  expect(result.usage.rateLimits.primary.usedPercent).toBe(92)
})
