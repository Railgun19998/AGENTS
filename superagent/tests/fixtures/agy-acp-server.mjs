import { createInterface } from 'node:readline'

export function serveAgy(scenario, args) {
  if (args[0] !== 'acp' || args.includes('--json-schema') || args.includes('--mode')) process.exit(20)
  const full = scenario === 'permission-full'
  if (args.includes('--dangerously-skip-permissions') !== full || args.includes('--sandbox') === full) process.exit(21)
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
  const configOptions = [{ id: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] }]
  let promptId, sessionId = 'native-cli', mode, model, effort, prompts = 0
  const update = value => send({ method: 'session/update', params: { sessionId: scenario === 'foreign' ? 'wrong-session' : sessionId, update: value } })
  const finish = text => {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    send({ id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10,
      cachedReadTokens: 50, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 80 } } })
  }
  createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line), p = message.params
    if (message.method === 'initialize') send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true,
      promptCapabilities: { image: scenario !== 'no-image' } } } })
    else if (message.method === 'session/new' || message.method === 'session/load') {
      if (message.method === 'session/load') {
        sessionId = p.sessionId
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"state":"ready","summary":"old replay"}' } })
      }
      send({ id: message.id, result: { ...message.method === 'session/new' ? { sessionId } : {},
        modes: { currentModeId: 'auto', availableModes: ['default', 'auto', 'plan'].map(id => ({ id, name: id })) }, configOptions } })
    } else if (message.method === 'session/set_mode') {
      mode = p.modeId
      if (scenario.startsWith('permission-') && mode !== (full ? 'auto' : scenario === 'permission-ask' ? 'default' : 'auto')) process.exit(22)
      send({ id: message.id, result: {} })
    } else if (message.method === 'session/set_model') { model = p.modelId; send({ id: message.id, result: {} }) }
    else if (message.method === 'session/set_config_option') {
      effort = p.value
      send({ id: message.id, result: { configOptions: configOptions.map(o => ({ ...o, currentValue: effort })) } })
    } else if (message.method === 'session/prompt') {
      if (scenario === 'guidance') {
        if (p.sessionId !== sessionId) process.exit(40)
        prompts++; promptId = message.id
        if (prompts === 1) setTimeout(() => finish('{"state":"ready","summary":"initial"}'), 100)
        else finish(JSON.stringify({ state: 'ready', summary: p.prompt[0].text, prompts, pid: process.pid }))
        return
      }
      if (scenario === 'image' && (p.prompt[1]?.type !== 'image' || p.prompt[1].mimeType !== 'image/png' || p.prompt[1].data !== 'aW1hZ2U=')) process.exit(31)
      if (scenario === 'single-agent' && !args.includes('--add-dir')) process.exit(32)
      promptId = message.id
      if (!mode || !['analyst', 'verifier'].some(role => p.prompt[0].text.includes(`本次身份：${role}`)) || !p.prompt[0].text.includes('JSON Schema')) process.exit(23)
      if (scenario.endsWith('-model') && model !== (scenario === 'selected-model' ? 'agent-model' : 'runtime-model')) process.exit(24)
      if (scenario === 'effort' && (model !== 'runtime-model' || effort !== 'high')) process.exit(25)
      if (scenario === 'rpc-error') { send({ id: message.id, error: { code: -32603, message: 'secret=never-expose' } }); return }
      if (scenario === 'malformed') { process.stdout.write('not JSON\n'); return }
      if (scenario === 'mode-drift') { update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' }); return }
      update({ sessionUpdate: 'tool_call', toolCallId: 'read-1', kind: 'read', title: 'Read fixture' })
      if (['approval', 'denied', 'denied-sensitive', 'missing-once', 'cancel', 'foreign-permission', 'read-only'].includes(scenario)) {
        send({ id: 'permission-1', method: 'session/request_permission', params: {
          sessionId: scenario === 'foreign-permission' ? 'wrong' : sessionId,
          toolCall: { toolCallId: 'command-1', kind: 'execute', title: 'Inspect fixture', rawInput: { CommandLine: 'Write-Output fixture', Cwd: p.cwd,
            ...scenario === 'denied-sensitive' ? { password: 'synthetic-sensitive-value' } : {} } },
          options: [{ optionId: 'persist-all', kind: 'allow_always', name: 'Always' },
            ...scenario === 'missing-once' ? [] : [{ optionId: 'one-operation', kind: 'allow_once', name: 'Once' }],
            { optionId: 'no', kind: 'reject_once', name: 'Reject' }] } })
      } else finish(scenario === 'invalid-answer' ? 'plain text' : '{"state":"ready","summary":"native CLI verified"}')
    } else if (message.id === 'permission-1') {
      const accepted = message.result?.outcome?.outcome === 'selected' && message.result.outcome.optionId === 'one-operation'
      if (message.result?.outcome?.optionId === 'persist-all') process.exit(26)
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'command-1', status: accepted ? 'completed' : 'failed' })
      finish(accepted ? '{"state":"ready","summary":"approved command completed"}' : 'Permission denied; verification incomplete.')
    }
  })
}
