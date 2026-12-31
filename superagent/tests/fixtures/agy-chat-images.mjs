/** Local ACP peer. The synthetic image only exists after an actual allow_once reply. */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [home, scenario, ...args] = process.argv.slice(2)
const development = args.includes('--log-file')
const sessionId = development ? 'chat-development-session' : 'chat-image-session'
const dir = join(home, '.gemini', 'antigravity-cli', 'brain', sessionId)
const file = join(dir, 'circle_1001.gif')
const agent = args[args.indexOf('--agent') + 1]
const rules = readFileSync(join(args[args.indexOf('--add-dir') + 1], '.agents/agents', agent + '.md'), 'utf8')
const tools = rules.match(/^tools: \[(.*)\]$/m)[1].split(', ')
assert.ok(args.includes('--sandbox') && !args.includes('--dangerously-skip-permissions'))
assert.match(rules, development ? /commandExecutionPolicy: sandbox/ : /commandExecutionPolicy: off/)
assert.equal(tools.includes('generate_image'), !development && scenario !== 'offline')
assert.equal(tools.includes('search_web'), scenario !== 'offline')
for (const name of ['run_command', 'write_to_file', 'edit_file']) assert.equal(tools.includes(name), development)
const send = body => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n')
const update = update => send({ method: 'session/update', params: { sessionId, update } })
let promptId
const mode = development ? 'default' : 'plan'
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line)
  if (method === 'initialize') send({ id, result: { protocolVersion: 1 } })
  else if (method === 'session/new') {
    if (development) writeFileSync(args[args.indexOf('--log-file') + 1],
      'I1230 09:01:02.123 22 server.go:10] ACP Request received: session/new\n' +
      'I1230 09:01:02.124 22 server.go:12] Creating new cascade trajectory (agentScript=true)\n')
    send({ id, result: { sessionId, modes: { availableModes: [{ id: mode }] } } })
  } else if (method === 'session/set_mode') {
    assert.equal(params.modeId, mode)
    send({ id, result: {} })
  } else if (method === 'session/set_model') send({ id, result: {} })
  else if (method === 'session/prompt') {
    promptId = id
    const toolCall = development ? { toolCallId: 'call', status: 'pending', title: 'Look up examples',
      name: 'search_web', kind: 'fetch', rawInput: { Query: 'circle' } } : { toolCallId: 'call', status: 'pending', title: 'Draw a circle',
      name: scenario === 'edit' ? 'edit_file' : 'generate_image', kind: scenario === 'edit' ? 'edit' : 'other',
      rawInput: { ImageName: 'circle', Prompt: 'circle' } }
    if (scenario !== 'offline') update({ sessionUpdate: 'tool_call', ...toolCall })
    // Some ACP permission frames repeat only a display title and correlation ID.
    if (development) delete toolCall.name
    send({ id: 'approval', method: 'session/request_permission', params: { sessionId, toolCall,
      options: [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'once' },
        { kind: 'reject_once', optionId: 'refused' }] } })
  } else if (id === 'approval') {
    const option = result?.outcome?.optionId
    assert.ok(option === 'once' || option === 'refused')
    if (development) assert.equal(option, 'once')
    else if (option === 'once') {
      mkdirSync(dir, { recursive: true })
      writeFileSync(file, Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'))
    }
    if (scenario !== 'offline') update({ sessionUpdate: 'tool_call_update', toolCallId: 'call',
      status: option === 'once' ? 'completed' : 'failed' })
    const response = development ? { title: 'Done', reply: 'Done' }
      : scenario === 'develop' ? { action: 'request_workspace' } : { title: 'Image', reply: '![circle](' + file + ')' }
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ response }) } })
    send({ id: promptId, result: { stopReason: 'end_turn' } })
  } else throw new Error('Unexpected ACP frame')
}
