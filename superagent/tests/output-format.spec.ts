import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { OutputFormat, OutputFormatError, formattedRun } from '../src/executor/adapters/output-format.ts'
import { VisualBlocksSchema } from '../src/cluster/visual-model.ts'
import { codexChatSchema } from '../src/executor/adapters/codex-chat-schema.ts'
import { FormalOutputSchema, MeetingPlanSchema, RevisionOutputSchema } from '../src/cluster/schema.ts'

const schema = z.toJSONSchema(z.object({ state: z.enum(['ready', 'blocked', 'failed']), summary: z.string(), blocks: VisualBlocksSchema }).strict())
const report = { state: 'ready', summary: '已检查', blocks: [{ type: 'chart', chart_type: 'bar', title: '实测', labels: ['零值', '未测试'], series: [{ name: '强度', values: [0, null] }] }] }
const receipt = (output: unknown) => ({ output, thread_id: 'original-thread', turn_id: 'original-turn' })

it('applies the actual Unicode resource pattern inside references, wrapping and correction without changing the wire schema', () => {
  const item = z.toJSONSchema(FormalOutputSchema.shape.steps.element.shape.exclusive_resources.unwrap().element)
  const root = { type: 'object', properties: { response: { anyOf: [{ type: 'array', items: { $ref: '#/$defs/key' } }, { type: 'null' }] } },
    required: ['response'], $defs: { key: item }, additionalProperties: false }
  const before = structuredClone(root), format = new OutputFormat(root)
  const response = ['db:课程_2.0', 'device:android-emulator', 'port:1', 'port:65535', 'device:𐐀']
  expect(format.read({ response: JSON.stringify(response) })).toEqual({ response })
  for (const key of ['device:{L}', 'db:', 'device:x/y', 'port:0', 'port:65536'])
    expect(() => format.read({ response: [key] })).toThrow(OutputFormatError)
  for (const changed of [[], response.slice(1), response.map(k => k.replace('课程', '学生'))])
    expect(() => format.preserve({ response, extra: 1 }, { response: changed })).toThrow(OutputFormatError)
  expect(root).toEqual(before)
})

it('accepts 19 formal steps with six device locks on the first submission including meeting and revision forms', async () => {
  const steps = Array.from({ length: 19 }, (_, i) => {
    const role = [7, 17].includes(i) ? 'document_builder' : 'executor'
    return { id: 's' + i, title: 'Step ' + i, role, agent_id: role, acceptance: '检查', depends_on: i ? ['s' + (i - 1)] : [],
      references: [], reuse_artifact_ids: [], input_files: [], output_files: [], write_paths: [],
      exclusive_resources: i % 3 === 1 ? ['device:android-emulator'] : [] }
  })
  const plan = { title: '项目', goal: '检查', approach: '按顺序', constraints: [], deliverables: ['结果'], steps,
    execution: { working_directory: 'C:/projects/demo', runtime: 'agent_profiles', tools: ['native-read-only'], network_access: false, external_data: '无', max_workers: 6 } }
  const correct = vi.fn()
  for (const [type, value] of [[FormalOutputSchema, { ...plan, blocks: [] }], [MeetingPlanSchema, plan],
    [RevisionOutputSchema, { revision_request: { reason: '设备' }, steps }]] as const) {
    const wire = z.toJSONSchema(type)
    const result = await formattedRun(wire, new AbortController().signal, 5000, undefined, undefined, async () => receipt(value), correct)
    expect(type.parse(result.output).steps.flatMap(s => s.exclusive_resources)).toEqual(Array(6).fill('device:android-emulator'))
  }
  expect(correct).not.toHaveBeenCalled()
})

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
it('recovers unescaped interior double quotes in JSON string values without model repair', async () => {
  const meetingSchema = z.toJSONSchema(z.object({
    text: z.string().trim().min(1),
    next: z.enum(['peer', 'user', 'ready', 'done']),
    draft: z.string().trim(),
  }).strict())
  const padding = '分析段落：'.repeat(420)
  const expectedText = `${padding}其中引用了 mode: "continue" 作为恢复策略，请确认。`
  const broken = `{"text": "${padding}其中引用了 mode: "continue" 作为恢复策略，请确认。", "next": "user", "draft": ""}`
  const correct = vi.fn()
  const result = await formattedRun(meetingSchema, new AbortController().signal, 1000, undefined, undefined, async () => receipt(broken), correct)
  expect(result).toEqual(receipt({ text: expectedText, next: 'user', draft: '' }))
  expect(correct).not.toHaveBeenCalled()

  const fenced = '```json\n' + broken + '\n```'
  expect(new OutputFormat(meetingSchema).read(fenced)).toEqual({ text: expectedText, next: 'user', draft: '' })

  const format = new OutputFormat(meetingSchema)
  // Quotes followed by comma, colon, braces, nested JSON snippets, fake keys, duplicate keys, and existing escapes
  expect(format.read('{"text": "支持 "continue", "pause" 两种模式", "next": "user", "draft": ""}')).toEqual({
    text: '支持 "continue", "pause" 两种模式', next: 'user', draft: '',
  })
  expect(format.read('{"text": "配置示例：{"mode": "continue"}，请参考", "next": "user", "draft": ""}')).toEqual({
    text: '配置示例：{"mode": "continue"}，请参考', next: 'user', draft: '',
  })
  expect(format.read('{"text": "示例 "foo", "fake": "bar" 写法", "next": "user", "draft": ""}')).toEqual({
    text: '示例 "foo", "fake": "bar" 写法', next: 'user', draft: '',
  })
  expect(format.read('{"text": "示例 "a", "next": "peer" 说明", "next": "user", "draft": ""}')).toEqual({
    text: '示例 "a", "next": "peer" 说明', next: 'user', draft: '',
  })
  expect(format.read('{"text": "保留 \\"已转义\\"、路径 C:\\\\ 与 mode: "continue"", "next": "done", "draft": ""}')).toEqual({
    text: '保留 "已转义"、路径 C:\\ 与 mode: "continue"', next: 'done', draft: '',
  })
  // Array elements with unescaped quotes
  const arrayFormat = new OutputFormat(z.toJSONSchema(z.object({ items: z.array(z.string()) }).strict()))
  expect(arrayFormat.read('{"items": ["状态 "ok"", "第二项"]}')).toEqual({ items: ['状态 "ok"', '第二项'] })
})
it('still rejects prose-wrapped, schema-invalid, or truncated JSON with bounded work', async () => {
  const meetingSchema = z.toJSONSchema(z.object({
    text: z.string().trim().min(1),
    next: z.enum(['peer', 'user', 'ready', 'done']),
    draft: z.string().trim(),
  }).strict())
  const format = new OutputFormat(meetingSchema)
  expect(() => format.read('已完成：{"text": "mode: "continue"", "next": "user", "draft": ""}')).toThrow('不是合法 JSON')
  expect(() => format.read('{"text": "mode: "continue"", "next": "invalid", "draft": ""}')).toThrow('不是合法 JSON')
  const truncated = '{"text": "' + '"a", '.repeat(80)
  const started = performance.now()
  expect(() => format.read(truncated)).toThrow('不是合法 JSON')
  expect(performance.now() - started).toBeLessThan(200)

  const correct = vi.fn(async () => { throw new Error('AGY 调用超时：已达到 10 秒总时限；未自动重试。') })
  await expect(formattedRun(meetingSchema, new AbortController().signal, 1000, undefined, undefined, async () => receipt('{broken'), correct))
    .rejects.toThrow(/输出不是合法 JSON.*AGY 调用超时/)
})
