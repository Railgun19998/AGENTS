import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { chatOutputSchema } from '../src/cluster/schema.ts'
import { codexChatSchema } from '../src/executor/adapters/codex-chat-schema.ts'
import { extendHostEnvelope, markHostEnvelope } from '../src/executor/adapters/host-envelope.ts'
import { formattedRun, OutputFormat, OutputFormatError } from '../src/executor/adapters/output-format.ts'

const action = { action: 'request_team' }
const legacy = { ...action, reason: '请生成待用户确认的主计划。' }
const team = z.toJSONSchema(z.object({ action: z.literal('request_team') }).strict())
const chat = chatOutputSchema('codex_app_server')
const envelope = (...anyOf: unknown[]) => markHostEnvelope({ type: 'object', additionalProperties: false,
  properties: { response: { anyOf } }, required: ['response'] })

it('accepts a resumed team request without a format retry, preserving the source and strict transport schema', async () => {
  const schema = envelope(z.toJSONSchema(chat), team)
  const correct = vi.fn()
  const result = await formattedRun(schema, new AbortController().signal, 5000, undefined, undefined,
    async () => ({ output: JSON.stringify({ response: legacy }), thread_id: 'original', turn_id: 'turn' }), correct)
  expect(result).toEqual({ output: { response: action }, thread_id: 'original', turn_id: 'turn' })
  expect(correct).not.toHaveBeenCalled()
  expect(codexChatSchema(schema).properties.response.anyOf[1].properties).toEqual({ action: { type: 'string', const: 'request_team' } })
})

it('supports title delegation and the existing single-response shorthand without mutating the input', () => {
  const schema = envelope(z.toJSONSchema(chat.omit({ title: true })), team)
  const format = new OutputFormat(extendHostEnvelope(schema, []).schema)
  const old = Object.freeze({ ...action, reason: '文'.repeat(1000) })
  expect(format.read(old)).toEqual({ response: action })
  expect(format.read({ response: old })).toEqual({ response: action })
  expect(format.read({ response: action })).toEqual({ response: action })
})

it('rejects disabled, non-chat and unmarked actions', () => {
  const reply = z.toJSONSchema(chat)
  for (const schema of [envelope(reply), envelope(team), structuredClone(envelope(reply, team))])
    expect(() => new OutputFormat(schema).read({ response: legacy })).toThrow(OutputFormatError)
})

it('never drops other fields or accepts a malformed legacy reason', () => {
  const other = z.toJSONSchema(z.object({ action: z.literal('another') }).strict())
  const format = new OutputFormat(envelope(z.toJSONSchema(chat), other, team))
  for (const response of [{ ...legacy, action: 'another' }, { ...legacy, extra: true }, { ...legacy, title: '任务' },
    ...[null, 1, '', '   ', '文'.repeat(1001)].map(reason => ({ ...action, reason }))])
    expect(() => format.read({ response })).toThrow(OutputFormatError)
  expect(() => format.read({ response: legacy, extra: true })).toThrow(OutputFormatError)
})
