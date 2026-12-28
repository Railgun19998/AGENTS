import { expect, it } from 'vitest'
import { resolve } from 'node:path'
import { codexModels, codexMetadata, CodexMetadataError } from '../src/executor/adapters/codex-models.ts'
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
it.each([['broken', 'protocol'], ['permission', 'protocol'], ['hang', 'timeout']] as const)('terminates a %s metadata child without accepting tools', async (scenario, kind) => {
  await expect(read(scenario, 1200)).rejects.toMatchObject({ kind })
})
it('rejects a pagination loop', async () => {
  await expect(read('loop')).rejects.toThrow('CLI 返回了无效分页')
})
it('reads account identity and quotas with no login refresh, model thread or inference', async () => {
  const result = await codexMetadata(process.execPath, undefined, async rpc => ({ account: await rpc('account/read', { refreshToken: false }), usage: await rpc('account/rateLimits/read', {}) }),
    { prefix: [resolve('tests/fixtures/codex-model-server.mjs'), 'normal'], timeout_ms: 5000 })
  expect(result.account.account.email).toBe('fixture@example.com')
  expect(result.usage.rateLimits.primary.usedPercent).toBe(92)
})

const quota = (scenario: string) => codexMetadata(process.execPath, undefined, rpc => rpc('account/rateLimits/read', {}),
  { prefix: [resolve('tests/fixtures/codex-model-server.mjs'), scenario], timeout_ms: 5000 })
it.each([
  ['unexpected status 401 Unauthorized', {}, 'auth', 401],
  ['account not logged in', {}, 'auth', undefined],
  ['HTTP 429 Too Many Requests', {}, 'rate_limited', 429],
  ['HTTP status code: 503', {}, 'upstream', 503],
  ['error sending request for url', { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 403 } } }, 'auth', 403],
  ['failed to fetch rate limits: error sending request for url', {}, 'network', undefined],
  ['request timed out', {}, 'timeout', undefined],
  ['error 429 on port 502, connection ID 500', { httpStatusCode: 900 }, 'rpc', undefined],
  ['HTTP 400 Bad Request', {}, 'rpc', 400],
] as const)('classifies quota RPC failures without exposing native details (%s)', async (message, data, kind, httpStatus) => {
  const rpc = { code: -32603, message: message + ' https://private.invalid/wham/usage?token=private-value', data: { ...data, token: 'private-value' } }
  const error = await quota('quota-rpc:' + JSON.stringify(rpc)).catch((error: unknown) => error)
  expect(error).toBeInstanceOf(CodexMetadataError)
  expect(error.kind).toBe(kind)
  expect(error.httpStatus).toBe(httpStatus)
  expect(error.cause).toBeUndefined()
  expect(String(error) + JSON.stringify(error)).not.toMatch(/private|wham|token/)
})
it('distinguishes process and protocol errors, ignoring unrelated CLI diagnostics', async () => {
  await expect(quota('quota-exit')).rejects.toMatchObject({ kind: 'cli' })
  await expect(quota('quota-malformed')).rejects.toMatchObject({ kind: 'protocol' })
  await expect(quota('quota-stderr')).resolves.toMatchObject({ rateLimits: { primary: { usedPercent: 92 } } })
})
