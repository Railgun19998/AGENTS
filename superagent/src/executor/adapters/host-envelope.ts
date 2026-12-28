/** Host-only schema identity. Enumerable symbols survive wrapper spreads but never enter model JSON. */
type Schema = Record<string, any>
const hostEnvelope = Symbol('agents-host-envelope-v1')
type Envelope = Schema & { [hostEnvelope]?: true }
export function isHostEnvelope(schema: Schema): boolean { return (schema as Envelope)[hostEnvelope] === true }
/** The attachment wrapper may require empty notes even for an otherwise standalone peer action. */
export function standalonePeerAction(schema: Schema, output: unknown) {
  if (!output || typeof output !== 'object') return false
  if (!('response' in output)) return !schema.required?.includes('attachment_notes') && Object.keys(output).length === 1
  if (!output.response || typeof output.response !== 'object' || Object.keys(output.response).length !== 1) return false
  if (!schema.required?.includes('attachment_notes')) return Object.keys(output).length === 1
  return isHostEnvelope(schema) && Object.keys(output).length === 2 && 'attachment_notes' in output &&
    Array.isArray(output.attachment_notes) && output.attachment_notes.length === 0
}
/** Register only schemas constructed by the host, never a schema inferred from a business field name. */
export function markHostEnvelope<T extends Schema>(schema: T): T {
  return Object.assign(schema, { [hostEnvelope]: true as const })
}
/** Hoist exact local targets into separate namespaces; supported validators require direct root $defs refs. */
function embed(root: Schema, definitions: Schema, namespace: string): Schema {
  const names = new Map<string, string>()
  const walk = (value: any): any => {
    if (Array.isArray(value)) return value.map(walk)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(Object.entries(value).map(([key, child]) => {
      if (key !== '$ref' || typeof child !== 'string' || !child.startsWith('#')) {
        if (['properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas'].includes(key) && child && typeof child === 'object')
          return [key, Object.fromEntries(Object.entries(child).map(([name, schema]) => [name, walk(schema)]))]
        if (['anyOf', 'oneOf', 'allOf', 'prefixItems', 'items', 'additionalProperties', 'additionalItems', 'contains', 'not', 'if', 'then', 'else', 'propertyNames', 'unevaluatedProperties', 'unevaluatedItems', 'contentSchema'].includes(key)) return [key, walk(child)]
        return [key, child] // enum/const/default/examples contain business values, not schema references.
      }
      let name = names.get(child)
      if (!name) {
        const path = child === '#' ? [] : child.startsWith('#/') ? child.slice(2).split('/').map(token => token.replaceAll('~1', '/').replaceAll('~0', '~')) : undefined
        if (!path) throw new Error('宿主外壳仅支持本地 JSON Pointer 引用，未改变原 Schema 约束。')
        const target = path.reduce((current: any, token) => current?.[token], root)
        if (target === undefined) throw new Error('宿主外壳引用不存在：' + child)
        let index = names.size
        while (Object.hasOwn(definitions, `${namespace}_${index}`)) index++
        name = `${namespace}_${index}`; names.set(child, name)
        definitions[name] = {}; definitions[name] = walk(target)
      }
      return [key, '#/$defs/' + name]
    }))
  }
  return walk(root)
}
export function extendHostEnvelope(schema: Schema, actions: Schema[], properties: Schema = {}, required: string[] = []) {
  const created = !isHostEnvelope(schema)
  const definitions = created ? {} : { ...schema.$defs }
  const transport: Schema = created ? markHostEnvelope({ type: 'object', additionalProperties: false,
    properties: { response: { anyOf: [embed(schema, definitions, 'agents_0')] } }, required: ['response'] }) : { ...schema }
  const prior = transport.properties.response
  const branches: Schema[] = prior.anyOf ?? [prior]
  const base = branches
  transport.properties = { ...transport.properties, ...properties,
    response: { anyOf: [...base, ...actions.map((action, index) => embed(action, definitions, `agents_${base.length + index}`))] } }
  if (Object.keys(definitions).length) transport.$defs = definitions
  transport.required = [...new Set([...(transport.required ?? []), ...required])]
  return { schema: transport, created,
    value(output: unknown): unknown {
      return output && typeof output === 'object' && 'response' in output ? (output as { response: unknown }).response : output
    },
    finish(output: unknown): unknown {
      if (created) return this.value(output)
      if (!output || typeof output !== 'object') return output
      const copy = { ...output }
      for (const name of Object.keys(properties)) delete (copy as Schema)[name]
      return copy
    } }
}
