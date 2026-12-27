/** Scripted ACP peer with real JSON-RPC over stdio. No AGY account or model calls. */
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const [scenario, ...args] = process.argv.slice(2)
const enabled = scenario !== 'disabled'
const agent = args.includes('--agent') && args[args.indexOf('--agent') + 1]
assert(args.includes('acp') && args.includes('--sandbox'))
if (agent) {
  const profile = readFileSync(join(args[args.indexOf('--add-dir') + 1], '.agents/agents', agent + '.md'), 'utf8')
  assert.equal(profile.match(/^tools: \[.*\]$/m)[0].includes('ask_question'), enabled)
  if (agent === 'cluster-text') {
    assert.equal(profile.match(/^tools: \[.*\]$/m)[0], enabled ? 'tools: [finish, ask_question]' : 'tools: [finish]')
    assert(profile.includes('commandExecutionPolicy: off') && profile.includes('inheritMcp: false'))
    const settings = JSON.parse(args[args.indexOf('--settings') + 1])
    assert(settings.toolPermission === 'strict' && ['read_file', 'command', 'mcp'].every(x => settings.permissions.deny.includes(x + '(*)')))
  }
}
const sessionId = 'form-session', toolCallId = 'user-plan'
const send = data => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
const update = update => send({ method: 'session/update', params: { sessionId, update } })
let prompt
function finish(reply) {
  const output = scenario === 'delivery' ? { response: { reply: '已收到复验选择，暂缓交付。', control: null, questions: [] } } : { reply }
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(output) } })
  send({ id: prompt, result: { stopReason: 'end_turn', sessionId } })
}
const properties = {
  action: { type: 'string', title: '下一步', oneOf: [
    { const: 'again', title: '重新打包', description: '包含缺少的文件' }, { const: 'done', title: '结束' }] },
  checks: { type: 'array', title: '复验', items: { anyOf: [{ const: 'a', title: '前端' }, { const: 'b', title: '归档' }] } },
  note: { type: 'string', description: '补充' },
}
if (scenario === 'delivery') properties.checks.minItems = 2
const request = { sessionId, mode: 'form', message: '请选择', requestedSchema: { type: 'object', properties, required: Object.keys(properties) } }
if (scenario === 'optional') {
  request.message = 'The agent has a question.'
  request.requestedSchema = { type: 'object', required: ['action'], properties: {
    action: { type: 'string', title: '下一步怎么安排？', description: '下一步怎么安排？',
      oneOf: [{ const: 'review', title: '先复核 (Recommended)' }, { const: 'wait', title: '等待' }] },
    action_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: 下一步怎么安排？' },
  } }
}
function ask(params) { send({ id: 'form-1', method: 'elicitation/create', params }) }
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result, error } = JSON.parse(line)
  if (method === 'initialize') {
    assert.deepEqual(params.clientCapabilities, enabled ? { elicitation: { form: {} } } : {})
    send({ id, result: { protocolVersion: 1, agentCapabilities: {
      _meta: { antigravity: { systemPrompt: { append: true } } }, loadSession: true } } })
  } else if (['session/new', 'session/load'].includes(method)) {
    if (scenario === 'replay') update({ sessionUpdate: 'tool_call', toolCallId, name: 'ask_question', kind: 'other' })
    send({ id, result: { sessionId, modes: { availableModes: ['default', 'auto', 'plan'].map(id => ({ id })) } } })
  } else if (method === 'session/set_mode' || method === 'session/set_model') send({ id, result: {} })
  else if (method === 'session/prompt') {
    const first = !prompt
    prompt = id
    if (scenario === 'peer') return first ? finish('producer') : ask(request)
    if (scenario === 'foreign') return ask({ ...request, sessionId: 'another' })
    if (scenario === 'url') return ask({ ...request, mode: 'url', url: 'https://invalid.example' })
    if (scenario === 'no-mode') return ask({ ...request, mode: undefined })
    if (scenario === 'unannounced') return ask({ ...request, toolCallId })
    if (scenario === 'other-call') {
      update({ sessionUpdate: 'tool_call', toolCallId, name: 'read_file', kind: 'read', status: 'pending' })
      return ask({ ...request, toolCallId })
    }
    if (scenario === 'replay') return ask({ ...request, toolCallId })
    if (scenario === 'standalone') update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '需要你选择下一步。' } })
    if (scenario === 'standalone' || scenario === 'disabled') return ask(request)
    if (scenario === 'permission') return send({ id: 'no', method: 'session/request_permission', params: { sessionId } })
    update({ sessionUpdate: 'tool_call', toolCallId, name: 'ask_question', kind: 'other', status: 'in_progress',
      rawInput: { questions: [{ question: 'not-for-events' }] } })
    if (scenario === 'renamed') return update({ sessionUpdate: 'tool_call_update', toolCallId, name: 'run_command' })
    if (scenario === 'extra-tool') return update({ sessionUpdate: 'tool_call', toolCallId: 'read', name: 'read_file', kind: 'read' })
    ask({ ...request, toolCallId })
    if (scenario === 'early-end') finish('unanswered')
  } else if (!method && id === 'form-1') {
    if (scenario === 'url' || scenario === 'no-mode') { assert.equal(error.code, -32602); return finish('unsupported') }
    if (scenario === 'cancel') assert.deepEqual(result, { action: 'cancel' })
    else if (scenario === 'optional') assert.deepEqual(result, { action: 'accept', content: { action: 'review' } })
    else assert.deepEqual(result, { action: 'accept', content: { action: 'again', checks: ['b', 'a'], note: '保留原版' } })
    if (scenario === 'duplicate') return ask(request)
    if (scenario !== 'standalone') update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', rawOutput: 'not-for-events' })
    finish(result.action)
  } else throw new Error('Unexpected ACP message')
})
