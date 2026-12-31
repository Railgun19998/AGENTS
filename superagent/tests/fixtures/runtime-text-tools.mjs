/** Offline CLI double. Real stdio relay; never invokes a provider. */
import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { strict as assert } from 'node:assert'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'

const [runtime, ...args] = process.argv.slice(2)
const emit = msg => process.stdout.write(JSON.stringify(msg) + '\n')
const name = 'agents_read_progress', answer = '确认收到 **测试**'
const check = instructions => {
  assert.ok(instructions.includes('role fixture'))
  assert.doesNotMatch(instructions, /按指定 JSON|JSON Schema|最终结果按指定|仅输出指定/)
}
let relay, rpc
const connect = async config => {
  relay = spawn(config.command, config.args, { stdio: 'pipe', windowsHide: true })
  const reader = createInterface({ input: relay.stdout })[Symbol.asyncIterator]()
  let seq = 0
  rpc = async (method, params = {}) => {
    relay.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) + '\n')
    return JSON.parse((await reader.next()).value).result
  }
  await rpc('initialize', { protocolVersion: '2025-06-18' })
  const list = await rpc('tools/list')
  assert.deepEqual(list.tools.map(t => t.name), [name])
}
const toolResult = async () => {
  const value = await rpc('tools/call', { name, arguments: {} })
  assert.deepEqual(JSON.parse(value.content[0].text), { result: 'observed' })
  return value
}
const sessionId = 'fake-thread', turnId = 'fake-turn'
const send = msg => emit({ jsonrpc: '2.0', ...msg })
const acp = update => send({ method: 'session/update', params: { sessionId, update } })
let prompt
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line)
  if (runtime === 'codex_app_server') {
    const event = (method, params) => emit({ method, params: { threadId: sessionId, turnId, ...params } })
    if (method === 'initialize') {
      assert.ok(params.capabilities.experimentalApi)
      emit({ id, result: {} })
    } else if (method === 'thread/start') {
      assert.deepEqual(params.dynamicTools.map(t => t.name), [name])
      check(params.developerInstructions)
      emit({ id, result: { thread: { id: sessionId, ephemeral: true }, isolatedDynamicTools: true,
        dynamicTools: params.dynamicTools, sandbox: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'never' } })
    } else if (method === 'turn/start') {
      assert.ok(!('outputSchema' in params))
      emit({ id, result: { turn: { id: turnId } } })
      event('item/started', { item: { type: 'dynamicToolCall', tool: name, id: 'native-id' } })
      emit({ id: 100, method: 'item/tool/call', params: { threadId: sessionId, turnId, tool: name, callId: 'native-id', arguments: {} } })
    } else if (id === 100) {
      assert.equal(JSON.parse(result.contentItems[0].text).result, 'observed')
      const tool = { type: 'dynamicToolCall', id: 'native-id', tool: name, status: 'completed', success: true }
      const msg = { type: 'agentMessage', phase: 'final_answer', id: 'one', text: answer }
      const earlier = { type: 'agentMessage', id: 'earlier', text: answer }
      event('item/completed', { item: tool })
      event('item/completed', { item: earlier })
      event('item/completed', { item: msg })
      event('turn/completed', { turn: { id: turnId, status: 'completed', items: [tool, earlier, msg] } })
    } else if (id !== undefined) emit({ id, result: {} })
  } else if (runtime === 'claude_cli') {
    assert.ok(!args.includes('--json-schema'))
    check(args[args.indexOf('--append-system-prompt') + 1])
    const config = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers
    const server = Object.keys(config)[0], tool = 'mcp__' + server + '__' + name
    await connect(config[server])
    const event = msg => emit({ session_id: sessionId, ...msg })
    event({ type: 'system', subtype: 'init', tools: [tool], mcp_servers: [{ name: server, status: 'connected' }], permissionMode: 'dontAsk' })
    const announce = () => event({ type: 'assistant', message: { id: 't', content: [{ type: 'tool_use', id: 'native-id', name: tool, input: {} }] } })
    // A busy host may process MCP before reading an already queued stdout tool_use.
    if (args.includes('late-stdout')) setTimeout(announce, 90)
    else if (!args.includes('no-stdout')) announce()
    const data = await toolResult()
    event({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'native-id', content: data.content }] } })
    for (const id of ['one', 'two']) event({ type: 'assistant', message: { id, content: [{ type: 'text', text: answer }] } })
    event({ type: 'result', subtype: 'success', result: answer })
  } else if (method === 'initialize') {
    const profile = readFileSync(join(args[args.indexOf('--add-dir') + 1], '.agents/agents', args[args.indexOf('--agent') + 1] + '.md'), 'utf8')
    check(profile)
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  } else if (method === 'session/new' || method === 'session/load') {
    await connect(params.mcpServers[0])
    send({ id, result: { sessionId, modes: { availableModes: [{ id: 'plan' }] } } })
  } else if (method === 'session/prompt') {
    assert.doesNotMatch(JSON.stringify(params.prompt), /JSON Schema/)
    prompt = id
    const tool = { name: 'call_mcp_tool', toolCallId: 'native-id', kind: 'execute', status: 'pending',
      rawInput: { ServerName: 'agents_read', ToolName: name, Arguments: {} } }
    acp({ ...tool, sessionUpdate: 'tool_call' })
    if (args.includes('no-permission')) {
      await rpc('tools/call', { name, arguments: {} })
      send({ id: prompt, result: { stopReason: 'end_turn' } })
      continue
    }
    const options = args.includes('deny') ? [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'no', kind: 'reject_once' }]
      : [{ optionId: 'once', kind: 'allow_once' }]
    send({ id: 100, method: 'session/request_permission', params: { sessionId, toolCall: tool, options } })
  } else if (id === 100 && args.includes('deny')) {
    assert.equal(result.outcome.optionId, 'no')
    acp({ sessionUpdate: 'tool_call_update', toolCallId: 'native-id', status: 'failed', rawOutput: 'permission denied' })
    acp({ sessionUpdate: 'agent_message_chunk', messageId: 'one', content: { type: 'text', text: '未授权的假结果' } })
    send({ id: prompt, result: { stopReason: 'end_turn' } })
  } else if (id === 100) {
    assert.equal(result.outcome.optionId, 'once')
    acp({ sessionUpdate: 'tool_call_update', toolCallId: 'native-id', status: 'completed', rawOutput: await toolResult() })
    for (const messageId of ['one', 'two']) acp({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: answer } })
    send({ id: prompt, result: { stopReason: 'end_turn' } })
  } else send({ id, result: {} })
}
relay?.stdin.end()
