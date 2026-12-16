/** Controlled protocol receipts; only the initial execution writes a synthetic file. */
import { createInterface } from 'node:readline'
import { appendFileSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const [runtime, scenario, log, ...args] = process.argv.slice(2)
const send = value => process.stdout.write(JSON.stringify(runtime === 'agy' && args.includes('acp') ? { jsonrpc: '2.0', ...value } : value) + '\n')
const chart = { type: 'chart', chart_type: 'bar', title: '数据', labels: ['零值', '未测试'], series: [{ name: '强度', values: [0, null] }] }
let enveloped = false
const report = correction => scenario === 'normalize'
  ? '```json\n' + JSON.stringify({ state: 'ready', summary: '原始结果', blocks: JSON.stringify([chart]) }) + '\n```'
  : JSON.stringify({ state: 'blocked', blocks: [chart], ...correction && scenario !== 'limit' ? { summary: '原记录为受阻。' } : {} })
const answer = correction => enveloped ? JSON.stringify({ response: JSON.parse(report(correction)) }) : report(correction)
const trace = (correction, toolsDisabled) => {
  appendFileSync(log, JSON.stringify({ correction, toolsDisabled }) + '\n')
  if (!correction) writeFileSync('executed.txt', 'one synthetic execution')
}
if (runtime === 'agy' && args.includes('--version')) { process.stdout.write('1.5.20'); process.exit(0) }
if (runtime === 'agy' && args.includes('--print')) {
  const rules = args[args.indexOf('--add-dir') + 1], hooks = JSON.parse(readFileSync(join(rules, '.agents/hooks.json'), 'utf8'))
  process.stdout.write('cluster-text-guard\tenabled\tPreToolUse\t*\tcommand\t' + hooks['cluster-text-guard'].PreToolUse[0].hooks[0].command + '\n'); process.exit(0)
}
if (runtime === 'agy' && args.includes('--json-schema')) {
  const schema = JSON.parse(readFileSync(args[args.indexOf('--json-schema') + 1], 'utf8'))
  if (schema.type !== 'object') { process.stderr.write('Error: invalid --json-schema: schema root must specify "type": "object"\n'); process.exit(1) }
  enveloped = !!schema.properties?.response
}
let correction = false
createInterface({ input: process.stdin }).on('line', line => {
  const value = JSON.parse(line), { id, method, params } = value
  if (runtime === 'codex') {
    if (method === 'initialize') send({ id, result: {} })
    if (method === 'config/read') send({ id, result: { config: { mcp_servers: { inherited: {} }, plugins: { inherited: {} } } } })
    if (method === 'thread/start') {
      correction = params.ephemeral
      if (correction && (params.config.features.shell_tool !== false || params.config.features.multi_agent !== false || params.config.web_search !== 'disabled')) process.exit(20)
      send({ id, result: { thread: { id: correction ? 'repair' : 'execution' }, approvalPolicy: params.approvalPolicy,
        sandbox: { type: correction ? 'readOnly' : 'workspaceWrite', networkAccess: false } } })
    }
    if (method === 'turn/start') {
      trace(correction, correction)
      const threadId = correction ? 'repair' : 'execution'
      send({ id, result: { turn: { id: 'turn' } } })
      if (!correction || scenario === 'repair-tool') send({ method: 'item/started', params: { threadId, item: { id: 'command', type: 'commandExecution' } } })
      send({ method: 'turn/completed', params: { threadId, turn: { id: 'turn', status: 'completed', items: [{ id: 'answer', type: 'agentMessage', text: answer(correction) }] } } })
    }
  } else if (runtime === 'claude') {
    if (value.type !== 'user') return
    correction = args.includes('--tools') && args[args.indexOf('--tools') + 1] === ''
    if (correction && (!args.includes('--strict-mcp-config') || !args.includes('--setting-sources=') || args.includes('--resume'))) process.exit(21)
    trace(correction, correction)
    send({ type: 'system', subtype: 'init', session_id: correction ? 'repair' : 'execution', permissionMode: correction ? 'dontAsk' : 'default', tools: correction ? [] : ['Bash'], mcp_servers: [] })
    if (!correction || scenario === 'repair-tool') send({ type: 'assistant', session_id: correction ? 'repair' : 'execution', message: { content: [{ type: 'tool_use', name: 'Bash' }] } })
    send({ type: 'result', session_id: correction ? 'repair' : 'execution', subtype: 'success', result: answer(correction) })
  } else if (args.includes('acp')) {
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } } })
    if (method === 'session/new') send({ id, result: { sessionId: 'execution', modes: { availableModes: [{ id: 'default' }] } } })
    if (['session/set_mode', 'session/set_model'].includes(method)) send({ id, result: {} })
    if (method === 'session/prompt') {
      // The native prompt puts the schema in its own paragraph before the task input.
      const schemaLine = params.prompt[0].text.split('\n').find(line => line.startsWith('{'))
      enveloped = !!JSON.parse(schemaLine).properties?.response
      trace(false, false)
      send({ method: 'session/update', params: { sessionId: 'execution', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer(false) } } } })
      send({ id, result: { stopReason: 'end_turn' } })
    }
  } else {
    if (value.event !== 'user') return
    trace(true, true)
    if (scenario === 'repair-tool') send({ event: 'step_update', step_update: { conversation_id: 'repair', step_type: 'run_command', state: 'ACTIVE' } })
    send({ event: 'result', result: { conversation_id: 'repair', status: 'SUCCESS', response: answer(true) } })
  }
})
if (runtime === 'agy' && !args.includes('acp')) send({ event: 'init', conversation_id: 'repair', init: { agent: 'cluster-text', permission_mode: 'strict', tools: ['finish'] } })
