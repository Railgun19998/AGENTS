import { isHostEnvelope } from './host-envelope.ts'

type Schema = Record<string, any>
// AGY 1.5.32 rejects JS Unicode escapes in the MeetingCheckSchema character class.
// Keep the exact guard so unrelated patterns and future command rules pass through unchanged.
const commandPattern = /^[^\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]+$/.source
const cliPattern = commandPattern.replace(/\\u([0-9a-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))

export function agySchema(schema: Schema): Schema {
  if (!isHostEnvelope(schema)) return schema
  const response = schema.properties?.response
  if (!Array.isArray(response?.anyOf)) return schema
  const anyOf = response.anyOf.map((branch: Schema, index: number) => {
    const fields = branch?.properties
    // The first branch is the business response, never a host action.
    if (!index || fields?.action?.const !== 'meeting_test' || fields.command?.pattern !== commandPattern) return branch
    return { ...branch, properties: { ...fields, command: { ...fields.command, pattern: cliPattern } } }
  })
  return { ...schema, properties: { ...schema.properties, response: { ...response, anyOf } } }
}
