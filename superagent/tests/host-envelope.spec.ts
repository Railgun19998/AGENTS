import { PlanningProbe } from '../src/cluster/planning-probe.ts'
/** All wrapper orders share one host envelope; business response fields keep their own meaning. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { visibleReasoner } from '../src/executor/adapters/visible-output.ts'
import { inspectionReasoner } from '../src/cluster/master-readonly.ts'
import { nativeFileReasoner } from '../src/cluster/native-file-context.ts'
import { OutputFormat } from '../src/executor/adapters/output-format.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { PlanningWeb } from '../src/cluster/planning-web.ts'
import { extendHostEnvelope, isHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()))
const config: ReasoningConfiguration = { input_id: 'input', runtime: { version: 0, path: '', model: '', api_key_env: '' },
  agent: { id: 'orchestrator', role: 'orchestrator', name: '', description: '', version: 0, runtime: 'codex_app_server', model: '', enabled: true, agent_md: '', skills: [], prompts: [] } }
const business = { type: 'object', additionalProperties: false, $defs: { Same: { type: 'string', minLength: 2 } },
  properties: { response: { $ref: '#/$defs/Same' }, value: { anyOf: [{ type: 'null' }, { type: 'number', minimum: 0 }] } }, required: ['response', 'value'] }
const final = { response: 'business response', value: 0 }
const orders = ['vif', 'vfi', 'ivf', 'ifv', 'fvi', 'fiv']
it.each(orders)('composes %s without confusing business response, while preserving references and validation', async order => {
  const dir = mkdtempSync(join(tmpdir(), 'host-envelope-')), store = new Store(join(dir, 'state.sqlite'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close())
  const emit = vi.fn(), execute = vi.fn(async () => ({ sources: [] })), web = { capability: { enabled: true }, execute } as unknown as PlanningWeb
  const actions = [
    { action: 'emit_user_message', id: 'hello', reply_to_input_id: 'input', text: 'received', completes_input: false },
    { action: 'list_attachments', offset: 0 },
    { action: 'planning_web_search', query: 'synthetic reference' },
  ]
  const run = vi.fn<Reasoner['run']>(async (_r, _i, schema) => {
    expect(schema.type).toBe('object')
    const format = new OutputFormat(schema)
    expect(format.read({ response: final })).toEqual({ response: final })
    expect(() => format.read({ response: { response: 'x', value: 0 } })).toThrow()
    expect(() => format.read({ response: { ...final, extra: true } })).toThrow()
    expect(() => format.read({ response: { response: 'valid' } })).toThrow()
    const value = actions.shift() ?? final
    return { output: { response: value }, thread_id: 'thread', turn_id: 'turn' }
  })
  let adapter: Reasoner = { run }
  for (const wrapper of order) adapter = wrapper === 'v' ? visibleReasoner(adapter) : wrapper === 'i' ? inspectionReasoner(adapter, undefined, web)
    : nativeFileReasoner(store, 'scope', 'owner', 'input', adapter)
  const original = structuredClone(business)
  const result = await adapter.run('orchestrator', '{}', business, new AbortController().signal,
    { ...config, visible_output: { input_id: 'input', emit } }, { directory: dir, read_only: true, network_access: false, event() {}, request: async () => ({}) })
  expect(result.output).toEqual(final)
  expect(business).toEqual(original)
  expect(emit).toHaveBeenCalledTimes(1); expect(execute).toHaveBeenCalledTimes(1)
  expect(run).toHaveBeenCalledTimes(4)
})
it('keeps the probe receipt across an intermediate message only within the same host turn', async () => {
  const execute = vi.fn(async () => ({ content: 'actual field name' }))
  const directory = mkdtempSync(join(tmpdir(), 'envelope-'))
  cleanup.push(() => { rmSync(directory, { recursive: true, force: true }); vi.unstubAllEnvs() })
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '["local_api:fixture"]')
  const probe = new PlanningProbe(directory, () => {}, new AbortController().signal)
  probe.execute = execute
  const inputs: any[] = []
  const adapter = visibleReasoner(inspectionReasoner({ async run(_role, input) {
    inputs.push(JSON.parse(input))
    const response = inputs.length === 1 ? { action: 'project_read', path: 'validation.txt', start_line: 1, lines: 1 }
      : inputs.length === 2 ? { action: 'emit_user_message', id: 'update', reply_to_input_id: 'input', text: '已核对文件', completes_input: false }
      : final
    return { output: { response }, thread_id: 'thread', turn_id: 'turn' }
  } }, probe, undefined))
  for (const input_id of ['input', 'next']) await adapter.run('orchestrator', '{}', business, new AbortController().signal,
    { ...config, agent: { ...config.agent, runtime: 'local_api', model: 'fixture' }, input_id, visible_output: { input_id, emit() {} } },
    { directory, purpose: 'master_readonly', read_only: true, network_access: false, event() {}, request: async () => ({}) })
  expect(execute).toHaveBeenCalledOnce()
  expect(inputs.map(v => v.inspection_results.length)).toEqual([0, 1, 1, 0])
  expect(inputs[2].inspection_results[0].result.content).toBe('actual field name')
})
it('treats a user-defined response object as business data in a standalone visible wrapper', async () => {
  const adapter = visibleReasoner({ run: async () => ({ thread_id: 'thread', turn_id: 'turn', output: { response: final } }) })
  const result = await adapter.run('orchestrator', '{}', business, new AbortController().signal, { ...config, visible_output: { input_id: 'input', emit() {} } })
  expect(result.output).toEqual(final)
})
it('keeps colliding definitions, root-local pointers and literal $ref data while host identity survives spreads', () => {
  const schema = { type: 'object', additionalProperties: false, $defs: { Same: { type: 'string', minLength: 2 } }, properties: {
    response: { $ref: '#/$defs/Same' }, copy: { $ref: '#/properties/response' }, literal: { type: 'object', additionalProperties: false,
      properties: { $ref: { const: '#/business-data' }, response: { const: 'literal' } }, required: ['$ref', 'response'],
      default: { $ref: '#/business-data', response: 'literal' } },
  }, required: ['response', 'copy', 'literal'] }
  const action = { type: 'object', additionalProperties: false, $defs: { Same: { type: 'number', minimum: 1 } }, properties: {
    action: { const: 'synthetic_action' }, value: { $ref: '#/$defs/Same' },
  }, required: ['action', 'value'] }
  const outer = extendHostEnvelope(schema, [action]), inner = extendHostEnvelope({ ...outer.schema }, [])
  expect(outer.created).toBe(true); expect(inner.created).toBe(false); expect(isHostEnvelope(inner.schema)).toBe(true)
  const format = new OutputFormat(inner.schema), value = { response: 'business', copy: 'same', literal: { $ref: '#/business-data', response: 'literal' } }
  expect(format.read({ response: value })).toEqual({ response: value })
  expect(format.read({ response: { action: 'synthetic_action', value: 1 } })).toEqual({ response: { action: 'synthetic_action', value: 1 } })
  expect(() => format.read({ response: { action: 'synthetic_action', value: 'wrong' } })).toThrow()
  expect(() => format.read({ response: { ...value, copy: 'x' } })).toThrow()
  expect(JSON.stringify(inner.schema)).not.toContain('agents-host-envelope-v1')
})
