/** ACP v1 elicitation/create. Only flat, session-bound forms cross into AGENTS. */
import { z } from 'zod'
import { answerError, UserQuestionsSchema, type UserQuestion } from './user-questions.ts'

const text = z.string().max(4000)
const label = text.refine(value => !!value.trim() && value === value.trim())
const bound = z.number().int().min(0).nullish()
const choices = z.array(label).min(1).max(64)
const named = z.array(z.object({ const: text, title: label, description: text.nullish() })).min(1).max(64)
const common = { title: text.nullish(), description: text.nullish(), _meta: z.unknown().optional() }
const numeric = { ...common, minimum: z.number().nullish(), maximum: z.number().nullish(), default: z.number().nullish() }
const field = z.discriminatedUnion('type', [
  z.strictObject({ ...common, type: z.literal('string'), enum: choices.nullish(), oneOf: named.nullish(),
    minLength: bound, maxLength: bound, default: text.nullish(), format: z.null().optional(), pattern: z.null().optional() }),
  z.strictObject({ ...common, type: z.literal('array'), minItems: bound, maxItems: bound, default: z.array(text).nullish(),
    items: z.strictObject({ type: z.literal('string').optional(), enum: choices.nullish(), anyOf: named.nullish(), _meta: z.unknown().optional() }) }),
  z.strictObject({ ...common, type: z.literal('boolean'), default: z.boolean().nullish() }),
  z.strictObject({ ...numeric, type: z.literal('integer') }),
  z.strictObject({ ...numeric, type: z.literal('number') }),
])
const form = z.strictObject({
  sessionId: z.string().min(1), toolCallId: z.string().min(1).nullish(), mode: z.literal('form'), message: text,
  _meta: z.unknown().optional(),
  requestedSchema: z.strictObject({ ...common, type: z.literal('object').optional(), additionalProperties: z.literal(false).optional(),
    properties: z.record(z.string(), field), required: z.array(z.string()).max(32).nullish() }),
})
type Value = string | number | boolean | string[]
const values = z.array(text).max(64)
const submitted = z.record(z.string(), z.union([values, z.object({ answers: values }).strict()]))
function invalid(): never { throw new Error('AGY 提问表单格式或回答不匹配。') }

function display(value?: string | null) {
  return (value ?? '').trim().replace(/\s*[(（]\s*recommended\s*[)）]/ig, '（推荐）')
    .replace(/^other$/i, '其他')
}
const generic = /^the agent has (?:a question|questions)[.。]?$/i
const freeForm = /^optional free[- ]form answer to\b\s*[:：]?\s*/i
function wording(parts: (string | null | undefined)[]) {
  return [...new Set(parts.map(display).filter(s => s && !generic.test(s)))].join('\n')
}

function options(property: z.infer<typeof field>): Array<{ title: string; const: string | boolean; description?: string | null }> | undefined {
  if (property.type === 'boolean') return [{ title: '是', const: true }, { title: '否', const: false }]
  if (property.type !== 'array' && property.type !== 'string') return
  const names = property.type === 'array' ? property.items.anyOf : property.oneOf
  const values = property.type === 'array' ? property.items.enum : property.enum
  if (names && values || property.type === 'array' && !names && !values) invalid()
  const list = (names ?? values?.map(value => ({ title: value, const: value, description: undefined })))
    ?.map(item => ({ ...item, title: display(item.title), description: display(item.description) }))
  if (list && (new Set(list.map(item => item.title)).size !== list.length ||
    new Set(list.map(item => item.const)).size !== list.length)) invalid()
  return list
}

/** A title is for display only. The agent receives the exact constant and type declared on the wire. */
export function agyForm(params: unknown) {
  const { message, requestedSchema: schema } = form.parse(params)
  const entries = Object.entries(schema.properties)
  const required = new Set(schema.required)
  if (!entries.length || entries.length > 32 || required.size !== (schema.required?.length ?? 0) ||
    schema.required?.some(id => !Object.hasOwn(schema.properties, id))) invalid()
  const converters = new Map<string, (values: string[]) => Value | undefined>()
  const choices = entries.filter(([, p]) => p.type === 'string' && (p.oneOf || p.enum))
  const intro = [message, schema.title, schema.description]
  const fields = entries.map(([id, property], index): UserQuestion => {
    let list = options(property)
    const multi = property.type === 'array'
    const lower = multi ? property.minItems : property.type === 'string' ? property.minLength
      : property.type === 'boolean' ? undefined : property.minimum
    const upper = multi ? property.maxItems : property.type === 'string' ? property.maxLength
      : property.type === 'boolean' ? undefined : property.maximum
    if (lower != null && upper != null && lower > upper ||
      multi && ((lower ?? 1) > list!.length || upper === 0)) invalid()
    // String constraints describe the exact ACP constant, never its visible title.
    if (property.type === 'string' && list) {
      list = list.filter(item => {
        const n = [...String(item.const)].length
        return (lower == null || n >= lower) && (upper == null || n <= upper)
      })
      if (!list.length) invalid()
    } else if (property.type === 'string' && (upper === 0 || (lower ?? 1) > 4000)) invalid()
    const limits: UserQuestion['limits'] = property.type === 'boolean' || property.type === 'string' && list ||
      (multi || property.type === 'string') && lower == null && upper == null ? undefined
      : { type: property.type, min: lower ?? undefined, max: upper ?? undefined }
    const optional = !required.has(id)
    const parts = [property.title, property.description].map(display)
    const hint = parts.find(part => freeForm.test(part))
    const supplement = property.type === 'string' && !list && (hint || parts.includes('其他'))
    const target = hint?.replace(freeForm, '').replace(/^["'“‘]|["'”’]$/g, '').trim()
    // Pair a generated Other field only with a uniquely identifiable single-choice question.
    const matches = supplement ? choices.filter(([key, p]) =>
      target ? [key, display(p.title), display(p.description), wording([p.title, p.description])].includes(target)
        : id === key + '_other' || choices.length === 1) : []
    const parent = optional && matches.length === 1 ? matches[0]![0] : undefined
    const title = supplement
      ? ['补充说明', ...parts.filter(part => part !== '其他' && part !== hint), ...(!parent && target ? [target] : [])]
      : parts
    const question = wording([...(index ? [] : intro), ...title]) || id
    const field = { id, question, ...(optional && { optional: true }), ...(parent && { supplement_for: parent }),
      ...(limits && { limits }), ...(list && { multi_select: multi, allow_custom: false, options: list.map(item => ({
      label: item.title, ...(item.description && item.description !== item.title ? { description: item.description } : {}),
    })) }) }
    converters.set(id, values => {
      if (answerError(field, values)) invalid()
      if (!values.length) return
      const converted = values.map(value => list ? list.find(option => option.title === value)?.const ?? invalid() : value)
      const first = converted[0]!
      if (property.type === 'boolean') return first
      if (multi) return converted.map(String)
      return property.type === 'string' ? String(first) : Number(first)
    })
    return field
  })
  const questions = UserQuestionsSchema.parse(fields)
  return { questions, respond(reply: unknown) {
    const answers = reply && typeof reply === 'object' && 'answers' in reply ? reply.answers : undefined
    if (!answers || typeof answers !== 'object' || !Object.keys(answers).length) return { action: 'cancel' as const }
    const batch = submitted.safeParse(answers)
    if (!batch.success || Object.keys(answers).some(id => !converters.has(id))) invalid()
    const content: Record<string, Value> = {}
    for (const [id, convert] of converters) {
      const item = batch.data[id]
      const value = convert(Array.isArray(item) ? item : item?.answers ?? [])
      if (value !== undefined) content[id] = value
    }
    return { action: 'accept' as const, content }
  } }
}
