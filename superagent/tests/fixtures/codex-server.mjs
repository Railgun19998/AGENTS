/** Protocol-only child used by adapter tests; never invokes a model, tool or external service. */
import { createInterface } from 'node:readline'
const scenario = process.argv[2]
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`)
const tier = scenario === 'configured' || scenario === 'tier-ignored' ? 'priority' : scenario === 'standard-resume' ? 'default' : undefined
const cliDefault = scenario === 'inherit-fast' ? 'priority' : scenario === 'inherit-standard' ? null : undefined
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  if (id === 901 && scenario.startsWith('question-')) {
    if (scenario === 'question-cancel' ? Object.keys(result.answers).length : result.answers.direction?.answers?.[0] !== 'Repack') process.exit(37)
    send({ method: 'turn/completed', params: { threadId: 'thread-test', turn: { id: 'turn-test', status: 'completed', items: [
      { id: 'answer', type: 'agentMessage', text: JSON.stringify({ reply: 'resumed' }) }] } } }); return
  }
  const expectedTier = method === 'thread/resume' && cliDefault !== undefined ? cliDefault : tier
  if (['thread/start', 'thread/resume', 'turn/start'].includes(method) && (params.serviceTier !== expectedTier || 'serviceTierForTurn' in params)) {
    send({ id, error: { code: -32032 } }); return
  }
  if (scenario === 'startup-hang') return
  if (method === 'initialize') send({ id, result: {} })
  if (method === 'model/list') send({ id, result: { data: [{ model: 'test', isDefault: true, inputModalities: scenario === 'text-model' ? ['text'] : ['text', 'image'] }] } })
  if (method === 'config/read') send({ id, result: { config: { service_tier: cliDefault, mcp_servers: { inherited: {} }, plugins: { inherited: { enabled: true } } } } })
  if (method === 'turn/steer' && scenario.startsWith('steer-')) {
    if (params.threadId !== 'thread-test' || params.expectedTurnId !== 'turn-test') process.exit(39)
    const note = text => ({ method: 'item/completed', params: { threadId: 'thread-test', turnId: 'turn-test',
      item: { type: 'agentMessage', phase: 'commentary', id: text, text } } })
    setTimeout(() => {
      send(note('original progress'))
      send({ method: 'item/started', params: note('already streaming').params })
      const ack = scenario === 'steer-refusal' ? { id, error: { code: -32001 } }
        : scenario === 'steer-gateway' ? { id, error: { code: 504 } }
        : { id, result: { turnId: scenario === 'steer-stale' ? 'old-turn' : 'turn-test' } }
      // A single stdout chunk must still respect wire order before dispatching a commentary item.
      const messages = [scenario === 'steer-missing' ? undefined : ack, note('already streaming'), note('second progress'), note('third progress'),
        { method: 'turn/completed', params: { threadId: 'thread-test', turn: { id: 'turn-test', status: 'completed',
          items: [{ id: 'final', type: 'agentMessage', phase: 'final_answer', text: '{"reply":"finished"}' }] } } }]
      process.stdout.write(messages.filter(Boolean).map(value => JSON.stringify(value) + '\n').join(''))
    }, 100)
    return
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    if (scenario === 'planning-host-action' && (!params.baseInstructions.includes('宿主结构化动作') || !params.baseInstructions.includes('规划联网搜索')
      || params.model !== 'selected-vision-model')) { send({ id, error: { code: -32030 } }); return }
    if (scenario === 'vision-pages' && params.model !== 'selected-vision-model') { send({ id, error: { code: -32002 } }); return }
    if (scenario === 'persistent-start' && (method !== 'thread/start' || params.ephemeral !== false)
      || ['persistent-resume', 'standard-resume', 'inherit-fast', 'inherit-standard'].includes(scenario)
      && (method !== 'thread/resume' || params.threadId !== 'thread-test')) { send({ id, error: { code: -32020 } }); return }
    if (scenario === 'agent-network' && (process.env.HTTP_PROXY !== 'http://127.0.0.1:7890' || process.env.https_proxy !== process.env.HTTP_PROXY
      || process.env.NO_PROXY !== 'localhost' || !params.baseInstructions.includes('普通 Agent 模式'))) { send({ id, error: { code: -32003 } }); return }
    if (scenario === 'configured' && (params.model !== 'configured-native-model' || !['custom-agent-md', 'custom-skill', 'custom-prompt'].every(text => params.baseInstructions.includes(text)))) { send({ id, error: { code: -32002 } }); return }
    if (params.config.mcp_servers.inherited.enabled !== false || params.config.plugins.inherited.enabled !== false
      || params.config.features.shell_tool !== false || params.config.web_search !== 'disabled') { send({ id, error: { code: -32001 } }); return }
    send({ id, result: { thread: { id: 'thread-test' }, serviceTier: scenario === 'tier-ignored' ? null : expectedTier,
      approvalPolicy: scenario === 'unsafe-policy' ? 'on-request' : 'never', sandbox: { type: 'readOnly', networkAccess: false } } })
  }
  if (method === 'turn/start') {
    if (scenario.startsWith('question-')) {
      if (!process.argv.includes('features.default_mode_request_user_input=true') || params.approvalPolicy !== 'never') process.exit(37)
      send({ id, result: { turn: { id: 'turn-test' } } })
      send({ id: 901, method: 'item/tool/requestUserInput', params: { threadId: 'thread-test',
        turnId: scenario === 'question-stale' ? 'old' : 'turn-test', isBlocking: true, itemId: 'ask',
        questions: [{ id: 'direction', header: 'Choice', question: 'Next step?', isSecret: scenario === 'question-secret',
          options: [{ label: 'Repack', description: 'Fix archive' }] }] } })
      return
    }
    if (scenario === 'planning-host-action') {
      const variants = params.outputSchema?.properties?.response?.anyOf
      if (JSON.stringify(variants).includes('project_read') || !['planning_web_search'].every(action => variants?.some(branch => branch.properties?.action?.const === action))
        || params.effort !== 'high') { send({ id, error: { code: -32031 } }); return }
      const action = params.input[0].text.includes('"phase":"web"') ? { action: 'planning_web_search', query: 'public docs' }
        : { action: 'planning_web_search', query: 'initial reference' }
      send({ id, result: { turn: { id: 'turn-test' } } })
      send({ method: 'turn/completed', params: { threadId: 'thread-test', turn: { id: 'turn-test', status: 'completed', items: [
        { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: JSON.stringify({ response: action }) }] } } }); return
    }
    if (scenario.startsWith('visible-union-')) {
      const schema = params.outputSchema, variants = schema?.properties?.response?.anyOf
      if (schema?.type !== 'object' || schema.anyOf || !variants?.some(branch => branch.properties?.action?.const === 'emit_user_message')
        || !schema.required.includes('response') || schema.additionalProperties !== false) {
        send({ id, error: { code: -32602 } }); return
      }
      const done = params.input[0].text.includes('visible_message_results')
      const report = variants.find(branch => branch.properties?.state)
      if (!report?.required.includes('blocks') || !report.properties.blocks.anyOf?.some(branch => branch.type === 'null')) {
        send({ id, error: { code: -32602 } }); return
      }
      const response = scenario === 'visible-union-action' && !done
        ? { action: 'emit_user_message', id: 'hello', reply_to_input_id: 'root', text: '你好。', completes_input: false, revision: null, state: null }
        : { state: 'ready', summary: 'final result', value: 0, blocks: null }
      const output = { response, ...scenario === 'visible-union-wrapped' ? { attachment_notes: ['source kept'] } : {} }
      send({ id, result: { turn: { id: 'turn-test' } } })
      send({ method: 'turn/completed', params: { threadId: 'thread-test', turn: { id: 'turn-test', status: 'completed', items: [
        { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: JSON.stringify(output) }] } } }); return
    }
    if (scenario === 'vision-pages' && (params.input.length !== 4 || !params.input[0].text.includes('scan.pdf')
      || JSON.stringify(params.input.slice(1).map(block => block.url)) !== JSON.stringify(['aW1hZ2U=', 'cGFnZS0x', 'cGFnZS0y'].map(data => 'data:image/png;base64,' + data))))
      { send({ id, error: { code: -32009 } }); return }
    if (scenario === 'context-compaction') send({ method: 'item/started', params: { threadId: 'thread-test', item: { id: 'compact', type: 'contextCompaction' } } })
    if (scenario === 'image' && (!params.input[0].text.includes('sample.png') || !params.input[1]?.url?.startsWith('data:image/png;base64,iVBOR')))
      { send({ id, error: { code: -32009 } }); return }
    if (['configured', 'vision-pages'].includes(scenario) ? params.effort !== 'high' : Object.hasOwn(params, 'effort')) { send({ id, error: { code: -32004 } }); return }
    send({ id, result: { turn: { id: 'turn-test' } } })
    if (scenario === 'intermediate' || scenario === 'native-commentary') {
      const text = scenario === 'native-commentary' ? 'Checking the file.' : '<agents-message>' + JSON.stringify({ action: 'emit_user_message', id: 'hello', reply_to_input_id: 'root', text: '你好。', completes_input: false }) + '</agents-message>'
      const base = { threadId: 'thread-test', turnId: 'turn-test', itemId: 'hello' }
      send({ method: 'item/reasoning/summaryTextDelta', params: { ...base, delta: text.replace('hello', 'private') } })
      for (const delta of [text.slice(0, 9), text.slice(9)]) send({ method: 'item/agentMessage/delta', params: { ...base, delta } })
      send({ method: 'item/completed', params: { ...base, item: { id: 'hello', type: 'agentMessage', phase: 'commentary', text } } })
      setTimeout(() => send({ method: 'turn/completed', params: { threadId: 'thread-test', turn: { id: 'turn-test', status: 'completed', items: [
        { id: 'final', type: 'agentMessage', phase: 'final_answer', text: '{"reply":"final result"}' }] } } }), 80)
      return
    }
    if (scenario.startsWith('token-')) {
      for (const total of [100, 100, 160]) send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-test', turnId: 'turn-test',
        tokenUsage: { total: { inputTokens: total, outputTokens: 20, cachedInputTokens: 80, reasoningOutputTokens: 10 } } } })
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 'foreign', turnId: 'turn-test', tokenUsage: { total: { inputTokens: 999999, outputTokens: 99 } } } })
      send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-test', turnId: 'foreign-turn', tokenUsage: { total: { inputTokens: 999999, outputTokens: 99 } } } })
      if (scenario === 'token-failure') { send({ method: 'turn/completed', params: { threadId: 'thread-test', turn: { id: 'turn-test', status: 'failed', error: { codexErrorInfo: 'internalServerError' } } } }); return }
    }
    if (scenario === 'hang' || scenario.startsWith('steer-')) return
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
    if (['quota', 'network-error', 'schema-error', 'schema-error-terminal'].includes(scenario)) {
      const raw = 'raw secret sk-do-not-show https://private.example/token'
      const error = scenario.startsWith('schema-error')
        ? { message: JSON.stringify({ error: { code: 'invalid_json_schema', message: raw }, status: 400 }), codexErrorInfo: 'other' }
        : { message: raw, codexErrorInfo: scenario === 'quota' ? 'usageLimitExceeded' : { httpConnectionFailed: { httpStatusCode: 502 } } }
      if (scenario !== 'schema-error-terminal') send({ method: 'error', params: { threadId: 'thread-test', turnId: 'turn-test', willRetry: !['quota', 'schema-error'].includes(scenario), error } })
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
