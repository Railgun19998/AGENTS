import { expect, it } from 'vitest'
import { z } from 'zod'
import { MeetingCheckSchema } from '../src/cluster/meeting-check.ts'
import { PlanningWebActionSchema } from '../src/cluster/planning-web.ts'
import { extendHostEnvelope, isHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import { agySchema } from '../src/executor/adapters/agy-schema.ts'
import { agySchemaDiagnostic } from '../src/executor/adapters/agy-reasoner.ts'
import { OutputFormat } from '../src/executor/adapters/output-format.ts'
import { nativePrompt, trackNativePrompt, type NativePromptDelivery } from '../src/executor/adapters/native-session.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

const check = z.toJSONSchema(MeetingCheckSchema)
const web = z.toJSONSchema(PlanningWebActionSchema)
const answer = z.toJSONSchema(z.object({ text: z.string(), next: z.string(), draft: z.string() }).strict())
const schema = extendHostEnvelope(answer, [web, check], { attachment_notes: { type: 'array', items: { type: 'string' } } }, ['attachment_notes']).schema

it('translates only the meeting command in a host action and preserves all UTF-16 exclusions', () => {
  const before = JSON.stringify(schema)
  const cli = agySchema(schema)
  const pattern = cli.properties.response.anyOf[2].properties.command.pattern
  const source = schema.properties.response.anyOf[2].properties.command.pattern
  expect(source).toContain('\\u202a')
  expect(pattern).not.toContain('\\u')
  expect(JSON.stringify(schema)).toBe(before)
  expect(isHostEnvelope(cli)).toBe(true)
  const original = new RegExp(source), adapted = new RegExp(pattern)
  for (let i = 0; i <= 65535; i++) {
    const char = String.fromCharCode(i)
    if (original.test(char) !== adapted.test(char)) throw Error('Mismatch at ' + i)
  }
  const format = new OutputFormat(schema)
  const action = { action: 'meeting_test', command: 'test', description: 'check' }
  const valid = { response: action, attachment_notes: [] }
  expect(format.read(valid)).toEqual(valid)
  expect(() => format.read('preface ' + JSON.stringify(valid))).toThrow()
  expect(() => format.read({ ...valid, response: { ...action, command: 'a\u202eb' } })).toThrow()
})

it('leaves unmarked, business, changed pattern and no-project schemas intact', () => {
  const business = JSON.parse(JSON.stringify(schema))
  const changed = structuredClone(check)
  Object.assign(changed.properties!.command!, { pattern: '\\u1234' })
  for (const value of [business, extendHostEnvelope(check, [changed]).schema,
    extendHostEnvelope(answer, [web]).schema, extendHostEnvelope(answer, []).schema])
    expect(agySchema(value)).toEqual(value)
})

it('classifies split stderr without leaking unknown fields or unrelated text', () => {
  const report = agySchemaDiagnostic()
  expect(report('private@example.com invalid --json-sch')).toBeUndefined()
  expect(report('ema: /properties/secret/pattern')).toBe('AGY 拒绝输出 Schema（invalid_json_schema）：请检查结构定义。')
  report('x'.repeat(9000) + '/properties/response/any')
  report('Of/2/properties/command/pattern invalid escape seq')
  expect(report('uence C:\\Users\\secret ' + 'token'.repeat(4000)))
    .toBe('AGY 拒绝输出 Schema（invalid_json_schema） response.anyOf[2].command.pattern：invalid escape sequence。')
})

it('keeps a compact AGY meeting reminder after inspection and restores full definitions on changes', () => {
  const config = { agent: { runtime: 'antigravity_cli' }, prompt_purpose: 'meeting' } as ReasoningConfiguration
  const delivery: NativePromptDelivery = {}
  trackNativePrompt(config, delivery)
  const prompt = (thread: string, value = schema) => nativePrompt(config, thread, 'rules', value, { purpose_scope: 'master_readonly' })
  const first = prompt('')
  first.confirm('thread')
  delivery.previous = delivery.delivered
  const next = prompt('thread')
  expect(next.continued).toBe(true)
  expect(next.schemaText).toMatch(/纯 JSON.*response.*text、next、draft/)
  expect(next.schemaText).not.toContain('anyOf')
  expect(next.schemaText).not.toContain('review')
  expect(prompt('new').schemaText).toContain('anyOf')
  expect(prompt('thread', answer).schemaText).toContain(JSON.stringify(answer))
  const review = extendHostEnvelope(z.toJSONSchema(z.object({
    text: z.string(), next: z.string(), draft: z.string(), review: z.enum(['none', 'agree', 'disagree', 'question', 'resolved']),
  }).strict()), [web, check]).schema
  const changed = prompt('thread', review)
  expect(changed.schemaText).toContain('disagree')
  changed.confirm('thread')
  delivery.previous = delivery.delivered
  expect(prompt('thread', review).schemaText).toContain('text、next、draft、review')
  expect(prompt('thread', review).schemaText).not.toContain('anyOf')
  expect(prompt('thread').schemaText).toContain('anyOf')
  delivery.previous = undefined
  first.confirm('thread')
  delivery.previous = delivery.delivered
  config.prompt_purpose = 'format_correction'
  expect(prompt('thread').schemaText).toContain('anyOf')
})
