import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { OutputFormat, OutputFormatError, formattedRun } from '../src/executor/adapters/output-format.ts'
import { VisualBlocksSchema } from '../src/cluster/visual-model.ts'
import { codexChatSchema } from '../src/executor/adapters/codex-chat-schema.ts'

const schema = z.toJSONSchema(z.object({ state: z.enum(['ready', 'blocked', 'failed']), summary: z.string(), blocks: VisualBlocksSchema }).strict())
const report = { state: 'ready', summary: '已检查', blocks: [{ type: 'chart', chart_type: 'bar', title: '实测', labels: ['零值', '未测试'], series: [{ name: '强度', values: [0, null] }] }] }
const receipt = (output: unknown) => ({ output, thread_id: 'original-thread', turn_id: 'original-turn' })

it('normalizes whole JSON fences and encoded object/array fields before requesting a model', async () => {
  const correct = vi.fn()
  const raw = '```json\n' + JSON.stringify({ ...report, blocks: JSON.stringify(report.blocks) }) + '\n```'
  const result = await formattedRun(schema, new AbortController().signal, 1000, undefined, undefined, async () => receipt(raw), correct)
  expect(result).toEqual(receipt(report)); expect(correct).not.toHaveBeenCalled()
  const nested = new OutputFormat(z.toJSONSchema(z.object({ response: z.object({ values: z.array(z.number().nullable()) }).strict() }).strict()))
  expect(nested.read(JSON.stringify({ response: JSON.stringify({ values: '[0,null]' }) }))).toEqual({ response: { values: [0, null] } })
})
it('removes only optional non-nullable nulls and preserves zero, nullable data and declared string content', () => {
  const format = new OutputFormat(z.toJSONSchema(z.object({ optional: z.string().optional(), measured: z.number().nullable().optional(),
    zero: z.number(), id: z.string(), text: z.string() }).strict()))
  expect(format.read({ optional: null, measured: null, zero: 0, id: '0012', text: '{"keep":"text"}' }))
    .toEqual({ measured: null, zero: 0, id: '0012', text: '{"keep":"text"}' })
  expect(new OutputFormat(schema).read({ state: 'ready', summary: '已检查', blocks: null })).toEqual({ state: 'ready', summary: '已检查' })
})
it('normalizes a unique union branch and local references without modifying the source schema', () => {
  const root = { type: 'object', additionalProperties: false, properties: { response: { anyOf: [{ $ref: '#/$defs/result' }, { type: 'array', items: { type: 'number' } }] } },
    required: ['response'], $defs: { result: { type: 'object', additionalProperties: false, properties: { value: { type: 'number' } }, required: ['value'] } } }
  const before = structuredClone(root)
  expect(new OutputFormat(root).read({ response: '{"value":0}' })).toEqual({ response: { value: 0 } }); expect(root).toEqual(before)
})
it('applies Codex strict transport conversion inside referenced definitions too', () => {
  const original = { type: 'object', properties: { response: { $ref: '#/$defs/report' } }, required: ['response'], additionalProperties: false,
    $defs: { report: { type: 'object', properties: { blocks: { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'number' }] } } }, additionalProperties: false } } }
  const converted = codexChatSchema(original)
  expect(converted.$defs.report.required).toEqual(['blocks'])
  expect(converted.$defs.report.properties.blocks.anyOf).toEqual([{ type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } }, { type: 'null' }])
  expect(original.$defs.report.properties.blocks).not.toHaveProperty('anyOf')
})
it.each([{ state: 'ready', summary: 4 }, { summary: '缺少状态' }, { state: 'ready', summary: '有额外字段', extra: true }])('does not guess missing facts or coerce scalar values in %j', output => {
  expect(() => new OutputFormat(schema).read(output)).toThrow(OutputFormatError)
})
it('does not extract a guessed JSON object out of explanatory prose', () => {
  expect(() => new OutputFormat(schema).read('已完成：' + JSON.stringify(report))).toThrow('不是合法 JSON')
})
it('does not fill required facts from JSON Schema defaults', () => {
  const format = new OutputFormat({ type: 'object', additionalProperties: false, properties: { state: { type: 'string', default: 'ready' } }, required: ['state'] })
  expect(() => format.read({})).toThrow(OutputFormatError)
})
it('repairs only the report at most twice and keeps original execution provenance', async () => {
  const execute = vi.fn(async () => receipt({ state: 'blocked' }))
  const correct = vi.fn(async (input: string, signal: AbortSignal) => {
    expect(input).toContain('output_format_correction'); expect(signal.aborted).toBe(false)
    return receipt({ state: 'blocked', summary: '原报告只记录了受阻。' })
  })
  const result = await formattedRun(schema, new AbortController().signal, 1000, undefined, undefined, execute, correct)
  expect(result.output).toEqual({ state: 'blocked', summary: '原报告只记录了受阻。' })
  expect(result.thread_id).toBe('original-thread'); expect(execute).toHaveBeenCalledTimes(1); expect(correct).toHaveBeenCalledTimes(1)
})
it.each(['state', 'data'])('rejects model corrections that change already valid %s', async kind => {
  const original = { ...report, summary: 4 }
  const correct = vi.fn(async () => receipt(kind === 'state' ? { ...report, state: 'blocked' }
    : { ...report, summary: '已检查', blocks: [{ ...report.blocks[0], series: [{ name: '强度', values: [1, 0] }] }] }))
  await expect(formattedRun(schema, new AbortController().signal, 1000, undefined, undefined, async () => receipt(original), correct)).rejects.toThrow('有效字段或数据')
  expect(correct).toHaveBeenCalledTimes(2)
})
it('leaves ambiguous union conversions unresolved', () => {
  const format = new OutputFormat({ anyOf: [
    { type: 'object', additionalProperties: true, properties: { a: { type: 'string' } } },
    { type: 'object', additionalProperties: true, properties: { b: { type: 'string' } } },
  ] })
  expect(() => format.read({ a: null, b: null })).toThrow(OutputFormatError)
})
it('preserves known facts inside an incomplete union branch', () => {
  const format = new OutputFormat(z.toJSONSchema(z.object({ response: z.union([
    z.object({ title: z.string(), value: z.number().nullable() }).strict(),
    z.object({ title: z.string(), reply: z.string() }).strict(),
  ]) }).strict()))
  expect(() => format.preserve({ response: { value: 0 } }, { response: { title: '结果', value: null } })).toThrow('有效字段或数据')
})
it('does not retry transport errors or an aborted execution', async () => {
  const correct = vi.fn(), signal = new AbortController().signal
  await expect(formattedRun(schema, signal, 1000, undefined, undefined, async () => { throw new Error('transport failed') }, correct)).rejects.toThrow('transport failed')
  const abort = new AbortController(); abort.abort()
  await expect(formattedRun(schema, abort.signal, 1000, undefined, undefined, async () => receipt({}), correct)).rejects.toThrow()
  expect(correct).not.toHaveBeenCalled()
})
it('shares the original deadline with report correction and strips task attachments and custom instructions', async () => {
  const config = { runtime: { version: 0, path: '', model: 'same-model', api_key_env: '' },
    agent: { id: 'executor', version: 0, role: 'executor', name: '实现', description: '', runtime: 'codex_app_server', model: 'same-model', enabled: true,
      agent_md: 'original task rules', skills: [{ id: 'one', name: 'task', content: 'execute work' }], prompts: [], }, attachments: [] } as const
  const correct = vi.fn(async (_input, signal, configuration) => {
    expect(configuration.agent.model).toBe('same-model'); expect(configuration.agent.skills).toEqual([]); expect(configuration.attachments).toBeUndefined()
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return receipt(report)
  })
  await expect(formattedRun(schema, new AbortController().signal, 50, config as any, undefined, async () => receipt({}), correct)).rejects.toThrow()
})
it.each(['', '   \n\t  ', undefined, null])('fails immediately on empty response (%j) without invoking format correction', async empty => {
  const correct = vi.fn(async () => receipt(report))
  await expect(formattedRun(schema, new AbortController().signal, 1000, undefined, undefined, async () => receipt(empty), correct)).rejects.toThrow(OutputFormatError)
  expect(correct).not.toHaveBeenCalled()
})
