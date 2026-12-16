import { expect, it, vi } from 'vitest'
import { resolve } from 'node:path'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { visibleReasoner } from '../src/executor/adapters/visible-output.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { markHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
it.each(['codex', 'claude'] as const)('separates %s explicit intermediate output from final JSON and internal thought', async runtime => {
  const emit = vi.fn(), config: ReasoningConfiguration = { runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'orchestrator', role: 'orchestrator', name: 'Master', description: '', version: 0, runtime: runtime === 'codex' ? 'codex_app_server' : 'claude_cli',
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] }, visible_output: { input_id: 'root', emit } }
  let completed = false
  const adapter = runtime === 'codex' ? new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/codex-server.mjs'), 'intermediate'], timeout_ms: 5000 })
    : new NativeCli('claude_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', 'intermediate'], timeout_ms: 5000 })
  const promise = adapter.run('orchestrator', 'original goal', { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'] },
    new AbortController().signal, config, runtime === 'claude' ? { directory: resolve('.'), read_only: false, network_access: true, event() {}, request: async () => ({}) } : undefined)
    .then(value => { completed = true; return value })
  await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(1), { interval: 5 })
  expect(completed).toBe(false)
  expect(emit.mock.calls[0]![0]).toMatchObject({ id: 'hello', text: '你好。' })
  expect((await promise).output).toEqual({ reply: 'final result' }); expect(emit).toHaveBeenCalledTimes(1)
})

it.each(['direct', 'action', 'wrapped'])('sends Codex an object root and preserves the %s result through visible output', async mode => {
  const emit = vi.fn(), config: ReasoningConfiguration = { runtime: { version: 0, path: '', model: '', api_key_env: '' },
    agent: { id: 'researcher', role: 'researcher', name: 'Research', description: '', version: 0, runtime: 'codex_app_server',
      model: '', enabled: true, agent_md: '', skills: [], prompts: [] }, visible_output: { input_id: 'root', emit } }
  const report = { type: 'object', additionalProperties: false, properties: { state: { type: 'string', enum: ['ready'] }, summary: { type: 'string' },
    value: { type: ['number', 'null'] }, blocks: { type: 'array', items: { type: 'string' } } }, required: ['state', 'summary', 'value'] }
  const schema = mode === 'wrapped' ? markHostEnvelope({ type: 'object', additionalProperties: false, properties: { response: report,
    attachment_notes: { type: 'array', items: { type: 'string' } } }, required: ['response', 'attachment_notes'] }) : report
  const before = { ...schema, ...structuredClone(schema) }
  const adapter = visibleReasoner(new CodexReasoner({ binary: process.execPath,
    prefix: [resolve('tests/fixtures/codex-server.mjs'), 'visible-union-' + mode], timeout_ms: 5000 }))
  const result = await adapter.run('researcher', JSON.stringify({ goal: 'original goal' }), schema, new AbortController().signal, config)
  const output = { state: 'ready', summary: 'final result', value: 0 }
  expect(result.output).toEqual(mode === 'wrapped' ? { response: output, attachment_notes: ['source kept'] } : output)
  expect(result.thread_id).toBe('thread-test'); expect(schema).toEqual(before)
  expect(emit).toHaveBeenCalledTimes(mode === 'action' ? 1 : 0)
  if (mode === 'action') expect(emit.mock.calls[0]![0]).toMatchObject({ id: 'hello', reply_to_input_id: 'root', text: '你好。' })
})
