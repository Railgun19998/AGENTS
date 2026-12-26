/** Protocol-only child. Record synthetic inputs, emit canned events, never launch a tool or a model. */
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const [runtime, scenario, audit, ...args] = process.argv.slice(2)
const flag = name => args[args.indexOf(name) + 1]
const record = value => appendFileSync(audit, JSON.stringify(value) + '\n')
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
const text = { text: '辅助模型接入检查' }
const result = scenario === 'malformed' ? { wrong_field: 'fixture' } : text
const threadId = 'synthetic-thread', turnId = 'synthetic-turn'
const capture = { cwd: process.cwd(), args }
if (runtime === 'antigravity_cli') {
  capture.profile = readFileSync(join(flag('--add-dir'), '.agents/agents/cluster-text.md'), 'utf8')
  capture.schema = JSON.parse(readFileSync(flag('--json-schema'), 'utf8'))
  send({ event: 'init', conversation_id: threadId, init: { permission_mode: 'strict', agent: 'cluster-text', tools: ['finish'] } })
}
record(capture)
createInterface({ input: process.stdin }).on('line', line => {
  const packet = JSON.parse(line)
  record({ packet })
  if (runtime === 'codex_app_server') {
    const { method, id } = packet
    if (method === 'initialize') send({ id, result: {} })
    if (method === 'config/read') send({ id, result: { config: { plugins: { inherited: { enabled: true } }, mcp_servers: { configured: {} } } } })
    if (method === 'thread/start') send({ id, result: { thread: { id: threadId }, approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false } } })
    if (method !== 'turn/start') return
    send({ id, result: { turn: { id: turnId } } })
    for (const n of [8, 25, 25]) send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId,
      tokenUsage: { total: { inputTokens: n, cachedInputTokens: 3, outputTokens: 5 } } } })
    send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, itemId: 'r1', delta: 'Synthetic auxiliary summary.' } })
    const items = [{ id: 'reply', type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(result) }]
    if (scenario === 'tool-item') send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'tool', type: 'fileChange' } } })
    if (scenario === 'tool-final') items.unshift({ id: 'tool', type: 'commandExecution', status: 'completed' })
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', items } } })
  } else if (runtime === 'antigravity_cli') {
    const usage = { output_tokens: 5, total_tokens: 30, cache_read_tokens: 3 }
    for (let i = 0; i < 2; i++) send({ event: 'step_update', step_update: {
      conversation_id: threadId, step_index: 1, step_type: 'agent_response', state: 'DONE', usage,
    } })
    send({ event: 'step_update', step_update: { conversation_id: threadId, step_index: 2, step_type: 'finish', state: 'DONE' } })
    send({ event: 'result', result: { conversation_id: threadId, num_turns: 1, status: 'SUCCESS', usage, structured_output: result } })
  } else if (runtime === 'claude_cli') {
    const usage = { input_tokens: 20, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 5 }
    const init = { type: 'system', subtype: 'init', session_id: threadId, tools: ['StructuredOutput'], permissionMode: 'dontAsk', mcp_servers: [] }
    if (scenario !== 'no-init') send(init)
    if (scenario === 'duplicate-init') send(init)
    if (scenario === 'tool') {
      send({ type: 'control_request', session_id: threadId, request_id: 'synthetic-request', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } })
      return
    }
    for (let i = 0; i < 2; i++) send({ type: 'assistant', session_id: threadId, message: { id: 'message', usage, content: [] } })
    send({ type: 'result', subtype: 'success', session_id: threadId, usage, structured_output: result })
  }
})
