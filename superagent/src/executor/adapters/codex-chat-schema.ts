/** Codex strict schemas require every property; optional chat fields travel as nullable values. */
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
type Schema = Record<string, any>
export function codexChatSchema(schema: Schema): Schema {
  const result: Schema = { ...schema }
  for (const key of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(schema[key])) result[key] = schema[key].map(codexChatSchema)
  if (result.oneOf) { result.anyOf = result.oneOf; delete result.oneOf }
  if (schema.items) result.items = codexChatSchema(schema.items)
  if (schema.properties) {
    const required = new Set<string>(schema.required ?? [])
    result.properties = Object.fromEntries(Object.entries<Schema>(schema.properties).map(([name, property]) => [name,
      required.has(name) ? codexChatSchema(property) : { anyOf: [codexChatSchema(property), { type: 'null' }] }]))
    result.required = Object.keys(schema.properties)
  }
  return result
}
/** Restore only optional nulls introduced by the transport; preserve schema-declared null data. */
export function chatSchemaValue(schema: Schema, value: unknown): unknown {
  const variants: Schema[] | undefined = schema.anyOf ?? schema.oneOf
  if (variants) {
    for (const variant of variants) {
      const candidate = chatSchemaValue(variant, value)
      if (!validateJsonSchemaValue(variant, candidate)) return candidate
    }
    return value
  }
  if (Array.isArray(value) && schema.items) return value.map(item => chatSchemaValue(schema.items, item))
  if (!value || typeof value !== 'object' || Array.isArray(value) || !schema.properties) return value
  return Object.fromEntries(Object.entries(value).flatMap(([name, item]) => {
    const property = schema.properties[name]
    if (property && item === null && !schema.required?.includes(name) && validateJsonSchemaValue(property, null)) return []
    return [[name, property ? chatSchemaValue(property, item) : item]]
  }))
}
