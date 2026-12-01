/** Codex strict schemas require every property; optional reply fields travel as nullable values. */
type Schema = Record<string, any>
export function codexChatSchema(schema: Schema): Schema {
  const result: Schema = { ...schema }
  for (const key of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(schema[key])) result[key] = schema[key].map(codexChatSchema)
  for (const key of ['$defs', 'definitions']) if (schema[key]) result[key] = Object.fromEntries(Object.entries<Schema>(schema[key]).map(([name, value]) => [name, codexChatSchema(value)]))
  if (result.oneOf) { result.anyOf = result.oneOf; delete result.oneOf }
  if (schema.items) result.items = codexChatSchema(schema.items)
  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') result.additionalProperties = codexChatSchema(schema.additionalProperties)
  if (schema.properties) {
    const required = new Set<string>(schema.required ?? [])
    result.properties = Object.fromEntries(Object.entries<Schema>(schema.properties).map(([name, property]) => [name,
      required.has(name) ? codexChatSchema(property) : { anyOf: [codexChatSchema(property), { type: 'null' }] }]))
    result.required = Object.keys(schema.properties)
  }
  return result
}
