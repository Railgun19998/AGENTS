/** Protocol-only child used by adapter tests; never invokes a model, tool or external service. */
import { createInterface } from 'node:readline'
const scenario = process.argv[2]
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`)
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (scenario === 'startup-hang') return
  if (method === 'initialize') send({ id, result: {} })
  if (method === 'model/list') send({ id, result: { data: [{ model: 'test', isDefault: true, inputModalities: scenario === 'text-model' ? ['text'] : ['text', 'image'] }] } })
  if (method === 'config/read') send({ id, result: { config: { mcp_servers: { inherited: {} }, plugins: { inherited: { enabled: true } } } } })
  if (method === 'thread/start' || method === 'thread/resume') {
    if (scenario === 'vision-pages' && params.model !== 'selected-vision-model') { send({ id, error: { code: -32002 } }); return }
    if (scenario === 'persistent-start' && (method !== 'thread/start' || params.ephemeral !== false)
      || scenario === 'persistent-resume' && (method !== 'thread/resume' || params.threadId !== 'thread-test')) { send({ id, error: { code: -32020 } }); return }
    if (scenario === 'agent-network' && (process.env.HTTP_PROXY !== 'http://127.0.0.1:7890' || process.env.https_proxy !== process.env.HTTP_PROXY
      || process.env.NO_PROXY !== 'localhost' || !params.baseInstructions.includes('普通 Agent 模式'))) { send({ id, error: { code: -32003 } }); return }
    if (scenario === 'configured' && (params.model !== 'configured-native-model' || !['custom-agent-md', 'custom-skill', 'custom-prompt'].every(text => params.baseInstructions.includes(text)))) { send({ id, error: { code: -32002 } }); return }
    if (params.config.mcp_servers.inherited.enabled !== false || params.config.plugins.inherited.enabled !== false
      || params.config.features.shell_tool !== false || params.config.web_search !== 'disabled') { send({ id, error: { code: -32001 } }); return }
    send({ id, result: { thread: { id: 'thread-test' }, approvalPolicy: scenario === 'unsafe-policy' ? 'on-request' : 'never', sandbox: { type: 'readOnly', networkAccess: false } } })
  }
  if (method === 'turn/start') {
    if (scenario === 'vision-pages' && (params.input.length !== 4 || !params.input[0].text.includes('scan.pdf')
      || JSON.stringify(params.input.slice(1).map(block => block.url)) !== JSON.stringify(['aW1hZ2U=', 'cGFnZS0x', 'cGFnZS0y'].map(data => 'data:image/png;base64,' + data))))
      { send({ id, error: { code: -32009 } }); return }
    if (scenario === 'context-compaction') send({ method: 'item/started', params: { threadId: 'thread-test', item: { id: 'compact', type: 'contextCompaction' } } })
    if (scenario === 'image' && (!params.input[0].text.includes('sample.png') || !params.input[1]?.url?.startsWith('data:image/png;base64,iVBOR')))
      { send({ id, error: { code: -32009 } }); return }
    if (['configured', 'vision-pages'].includes(scenario) ? params.effort !== 'high' : Object.hasOwn(params, 'effort')) { send({ id, error: { code: -32004 } }); return }
    send({ id, result: { turn: { id: 'turn-test' } } })
    if (scenario.startsWith('token-')) {
      for (const total of [100, 100, 160]) send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-test', turnId: 'turn-test',
        tokenUsage: { total: { inputTokens: total, outputTokens: 20, cachedInputTokens: 80, reasoningOutputTokens: 10 } } } })
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 'foreign', turnId: 'turn-test', tokenUsage: { total: { inputTokens: 999999, outputTokens: 99 } } } })
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-test', turnId: 'foreign-turn', tokenUsage: { total: { inputTokens: 999999, outputTokens: 99 } } } })
      if (scenario === 'token-failure') { send({ method: 'turn/completed', params: { threadId: 'thread-test', turn: { id: 'turn-test', status: 'failed', error: { codexErrorInfo: 'internalServerError' } } } }); return }
    }
    if (scenario === 'hang') return
    if (['progress', 'endless-progress', 'foreign-progress'].includes(scenario)) {
      const timer = setInterval(() => send({ method: 'item/reasoning/summaryTextDelta', params: {
        threadId: scenario === 'foreign-progress' ? 'foreign-thread' : 'thread-test', turnId: 'turn-test', delta: 'working' } }), 100)
      if (scenario === 'progress') setTimeout(() => {
        clearInterval(timer)
        send({ method: 'turn/completed', params: { threadId: 'thread-test', turn: { id: 'turn-test', status: 'completed', items: [
          { id: 'answer', type: 'agentMessage', text: JSON.stringify({ reply: 'finished' }) }] } } })
      }, 1400)
      return
    }
    if (scenario === 'quota' || scenario === 'network-error') {
      const error = { message: 'raw secret sk-do-not-show https://private.example/token', codexErrorInfo: scenario === 'quota' ? 'usageLimitExceeded' : { httpConnectionFailed: { httpStatusCode: 502 } } }
      send({ method: 'error', params: { threadId: 'thread-test', turnId: 'turn-test', willRetry: scenario !== 'quota', error } })
      if (scenario !== 'quota') send({ method: 'turn/completed', params: { threadId: 'thread-test', turn: { id: 'turn-test', status: 'failed', error } } })
      return
    }
    if (scenario === 'permission') { send({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-test' } }); return }
    if (scenario === 'tool') { send({ method: 'item/started', params: { threadId: 'thread-test', item: { type: 'commandExecution' } } }); return }
    if (scenario === 'broken') { process.stdout.write('invalid JSON\n'); return }
    send({ method: 'item/completed', params: { threadId: 'other-thread', item: { id: 'foreign', type: 'agentMessage', text: 'bad' } } })
    send({ method: 'item/completed', params: { threadId: 'thread-test', item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: JSON.stringify({ role: 'researcher', reply: 'ready' }) } } })
    send({ method: 'turn/completed', params: { threadId: 'thread-test', turn: { id: 'turn-test', status: scenario === 'failed' ? 'failed' : 'completed', items: [] } } })
  }
})
