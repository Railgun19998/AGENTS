/** A local stdio protocol endpoint; records exact host bytes and never calls a model or business tool. */
import { createInterface } from 'node:readline'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
const [log, statePath, encoded] = process.argv.slice(2), value = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'))
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { threads: 0, turns: 0 }
let thread = ''
const send = data => process.stdout.write(JSON.stringify(data) + '\n')
function wrap(schema, value, root = schema) {
  if (schema.$ref) return wrap(schema.$ref.slice(2).split('/').reduce((v, key) => v[key], root), value, root)
  if (schema.anyOf) {
    const variant = schema.anyOf.find(item => item.properties?.action?.const === value?.action)
      ?? schema.anyOf.find(item => !item.properties?.action && (item.properties || item.$ref)) ?? schema.anyOf[0]
    return wrap(variant, value, root)
  }
  if (schema.properties?.response?.anyOf) {
    const result = { response: wrap(schema.properties.response, value, root) }
    for (const key of schema.required ?? []) if (!(key in result)) result[key] = key === 'attachment_notes' ? [] : null
    return result
  }
  const result = { ...value }
  for (const key of schema.required ?? []) if (!(key in result) && schema.properties?.[key]?.anyOf?.some(v => v.type === 'null')) result[key] = null
  return result
}
createInterface({ input: process.stdin }).on('line', line => {
  appendFileSync(log, line + '\n')
  const m = JSON.parse(line), p = m.params ?? {}
  if (m.id === undefined) return
  if (m.method === 'initialize') send({ id: m.id, result: {} })
  else if (m.method === 'config/read') send({ id: m.id, result: { config: {} } })
  else if (m.method === 'model/list') send({ id: m.id, result: { data: [{ model: 'synthetic', inputModalities: ['text', 'image'] }] } })
  else if (m.method === 'thread/start' || m.method === 'thread/resume') {
    thread = p.threadId ?? 'audit-thread-' + ++state.threads
    writeFileSync(statePath, JSON.stringify(state))
    send({ id: m.id, result: { thread: { id: thread }, approvalPolicy: p.approvalPolicy, approvalsReviewer: p.approvalsReviewer,
      sandbox: { type: p.sandbox === 'workspace-write' ? 'workspaceWrite' : p.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'readOnly', networkAccess: false } } })
  } else if (m.method === 'turn/start') {
    const id = 'audit-turn-' + ++state.turns; writeFileSync(statePath, JSON.stringify(state))
    send({ id: m.id, result: { turn: { id } } })
    send({ method: 'turn/completed', params: { threadId: thread, turn: { id, status: value.audit_fail ? 'failed' : 'completed',
      items: [{ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(wrap(p.outputSchema, value)) }] } } })
  } else send({ id: m.id, result: {} })
})
