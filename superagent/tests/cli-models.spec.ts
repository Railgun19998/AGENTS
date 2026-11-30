import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { claudeModels, agyModels } from '../src/executor/adapters/cli-models.ts'
const directories: string[] = [], script = resolve('tests/fixtures/cli-model-server.mjs')
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function options(runtime: string, scenario: string, timeout_ms = 4000) {
  const directory = mkdtempSync(join(tmpdir(), 'cli-models-')); directories.push(directory)
  return { directory, timeout_ms, prefix: [script, runtime, scenario, ...(runtime === 'agy' ? [join(directory, 'queries.jsonl')] : [])] }
}
it('reads Claude initialization metadata without sending a user message or enabling tools', async () => {
  const result = await claudeModels(process.execPath, undefined, options('claude', 'success'))
  expect(result.default_model).toBe('default')
  expect(result.models[0]!.reasoning_efforts!.map(item => item.id)).toEqual(['low', 'high', 'future-effort'])
  expect(result.models.map(model => model.reasoning_status)).toEqual(['supported', 'unsupported', 'unknown'])
})
it.each(['permission', 'broken', 'foreign', 'hang'])('closes a Claude %s discovery without tools or inference', async scenario => {
  await expect(claudeModels(process.execPath, undefined, options('claude', scenario, 800))).rejects.toThrow('查询失败')
})
const config = { version: 0, path: process.execPath, model: '', api_key_env: '' }, proxy = { mode: 'direct' as const, url: '', no_proxy: '' }
it('reads the actual AGY tabular catalog without unsupported output flags or inferring a default model', async () => {
  const settings = options('agy', 'tabular'), result = await agyModels(config, proxy, '', settings)
  expect(result.default_model).toBe('')
  expect(result.models.map(({ id, label }) => ({ id, label }))).toEqual([{ id: 'account-model-high', label: 'Account High' }, { id: 'account-model-low', label: 'Account Low' }])
  expect(result.models[0]!.reasoning_efforts!.map(item => item.id)).toEqual(['high', 'low'])
  expect(readFileSync(join(settings.directory, 'queries.jsonl'), 'utf8').trim()).toBe('["models"]')
})
it.each(['malformed', 'empty'])('rejects an AGY %s catalog instead of inventing model rows', async scenario => {
  await expect(agyModels(config, proxy, '', options('agy', scenario))).rejects.toThrow('模型目录格式无效')
})
it('derives AGY efforts only from the selected account catalog and queries an opaque selected model', async () => {
  const result = await agyModels(config, proxy, 'opaque', options('agy', 'success'))
  expect(result.models[0]).toMatchObject({ id: 'account-model-high', reasoning_status: 'supported', default_reasoning_effort: 'high',
    reasoning_efforts: [{ id: 'high', label: 'high' }, { id: 'low', label: 'low' }] })
  expect(result.models.find(model => model.id === 'opaque')).toMatchObject({ reasoning_status: 'supported', default_reasoning_effort: 'medium',
    reasoning_efforts: [{ id: 'medium', label: 'medium' }, { id: 'max', label: 'max' }] })
  expect(result.models.find(model => model.id === 'fixed')!.reasoning_status).toBe('unknown')
})
it('distinguishes fixed-effort AGY models from query failures and unknown response formats', async () => {
  expect((await agyModels(config, proxy, 'fixed', options('agy', 'success'))).models.find(model => model.id === 'fixed')!.reasoning_status).toBe('unsupported')
  for (const scenario of ['failed', 'unknown']) expect((await agyModels(config, proxy, 'opaque', options('agy', scenario))).models.find(model => model.id === 'opaque')!.reasoning_status).toBe('unknown')
})
it('never sends a print prompt to an old AGY version or queries a model outside its account catalog', async () => {
  const old = options('agy', 'old')
  expect((await agyModels(config, proxy, 'opaque', old)).models.find(model => model.id === 'opaque')!.reasoning_status).toBe('unknown')
  expect(readFileSync(join(old.directory, 'queries.jsonl'), 'utf8')).not.toContain('--print')
  const unknown = options('agy', 'success')
  await agyModels(config, proxy, 'not-in-catalog', unknown)
  expect(readFileSync(join(unknown.directory, 'queries.jsonl'), 'utf8')).not.toContain('--print')
})
