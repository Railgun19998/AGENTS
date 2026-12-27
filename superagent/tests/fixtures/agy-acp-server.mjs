import { createInterface } from 'node:readline'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function serveAgy(scenario, args, auditPath) {
  const audit = event => { if (auditPath) appendFileSync(auditPath, JSON.stringify({ event }) + '\n') }
  if (args[0] !== 'acp' || args.includes('--json-schema') || args.includes('--mode')) process.exit(20)
  const full = scenario === 'permission-full' || scenario === 'auth-required-full'
  if (args.includes('--dangerously-skip-permissions') !== full || args.includes('--sandbox') === full) process.exit(21)
  const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
  const configOptions = [{ id: 'thought_level', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] }]
  let promptId, sessionId = 'native-cli', mode, model, effort, prompts = 0, guidedText = ''
  const update = value => send({ method: 'session/update', params: { sessionId: scenario === 'foreign' ? 'wrong-session' : sessionId, update: value } })
  const finish = text => {
    if (scenario === 'usage-update') update({ sessionUpdate: 'usage_update', used: 53000, size: 200000 })
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    send({ id: promptId, result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 10,
      cachedReadTokens: 50, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 80 } } })
  }
  createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line), p = message.params
    if (scenario.startsWith('boot-')) {
      const first = !existsSync(auditPath)
      audit(message.method)
      if (scenario === 'boot-disconnect' && message.method === 'session/prompt') process.exit(42)
      if (scenario === 'boot-slow' && message.method === 'session/load')
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 31000)
      if ((message.method === 'initialize' && (scenario === 'boot-stuck' || scenario === 'boot-once' && first))
        || scenario === 'boot-mode' && message.method === 'session/set_mode'
        || scenario === 'boot-sent' && message.method === 'session/prompt') return
    }
    if (message.method === 'initialize') {
      // Interactive sessions may advertise form input. No URL, terminal, filesystem or other client grants.
      if (!['{}', '{"elicitation":{"form":{}}}'].includes(JSON.stringify(p.clientCapabilities))) process.exit(41)
      send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: scenario !== 'load-disabled',
        _meta: { antigravity: { systemPrompt: { append: scenario !== 'missing-append' } } },
        promptCapabilities: { image: scenario !== 'no-image' } } } })
    }
    else if (message.method === 'session/new' || message.method === 'session/load') {
      if (scenario === 'read-only') {
        const name = args[args.indexOf('--agent') + 1], dir = args[args.indexOf('--add-dir') + 1]
        const rule = readFileSync(join(dir, '.agents/agents', name + '.md'), 'utf8')
        if (!rule.includes('tools: [search_web]') || !rule.includes('commandExecutionPolicy: off') || p.mcpServers.length) process.exit(59)
      } else if (args[args.indexOf('--agent') + 1]?.startsWith('cluster-chat-')) {
        const name = args[args.indexOf('--agent') + 1], dir = args[args.indexOf('--add-dir') + 1]
        if (existsSync(join(dir, '.agents/hooks.json'))) process.exit(58)
        const rule = readFileSync(join(dir, '.agents/agents', name + '.md'), 'utf8')
        if (!rule.includes('excludeDefaultComponents: true') || !rule.includes('run_command') || !rule.includes('edit_file')) process.exit(59)
        const names = ['learn', 'usage', 'plan', ...Array.from({ length: 12 }, (_, i) => 'extra-' + i)]
        if (scenario === 'chat-fallback') {
          process.stderr.write('Agent "' + name + '" not found, falling back to default\n')
          return
        }
        update({ sessionUpdate: 'available_commands_update', availableCommands: names.map(name => ({ name })) })
      } else if (scenario === 'meeting-image') {
        update({ sessionUpdate: 'available_commands_update', availableCommands: ['plan', 'learn', 'usage'].map(name => ({ name })) })
      } else if (scenario.startsWith('investigate-')) {
        if (args.filter(a => a === '--add-dir').length !== 1 || existsSync(join(args[args.indexOf('--add-dir') + 1], '.agents/hooks.json'))) process.exit(58)
        const name = args[args.indexOf('--agent') + 1]
        if (!/^cluster-read-[0-9a-f]{24}$/.test(name)) process.exit(54)
        const rule = readFileSync(join(args[args.indexOf('--add-dir') + 1], '.agents/agents', name + '.md'), 'utf8')
        const tools = scenario === 'investigate-offline' ? 'finish' : 'search_web'
        if (!rule.includes('excludeDefaultComponents: true') || !rule.includes('不能改变授权')
          || !rule.includes('tools: [' + tools + ']') || !rule.includes('inheritMcp: false')) process.exit(55)
        const names = ['plan', 'learn', 'usage']
        if (scenario === 'investigate-fallback') {
          process.stderr.write('Agent "' + name + '" not found, falling back to default\n')
          return
        }
        if (scenario === 'investigate-online') names.push(...Array.from({ length: 12 }, (_, i) => 'extra-' + i))
        const announce = () => update({ sessionUpdate: 'available_commands_update', availableCommands: names.map(name => ({ name })) })
        if (scenario !== 'investigate-offline') announce()
      } else if (full ? !args.includes('cluster-native') : args.includes('--agent') || !p._meta?.antigravity?.systemPrompt?.append?.includes('不能改变授权')) process.exit(49)
      if (scenario.startsWith('auth-required')) { send({ id: message.id, error: { code: -32000, message: 'Authentication required', data: { stderr: 'private-refresh-token-sentinel' } } }); return }
      if (message.method === 'session/load') {
        if (scenario === 'missing-conflict') {
          send({ id: message.id, error: { code: -32002, message: 'Session not found', data: { sessionId: 'other' } } })
          return
        }
        if (scenario === 'missing-load' || scenario === 'missing-other') {
          send({ id: message.id, error: { code: -32002, message: 'Session not found: ' + (scenario === 'missing-load' ? p.sessionId : 'different') } })
          return
        }
        sessionId = p.sessionId
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"state":"ready","summary":"old replay"}' } })
      }
      const incomplete = scenario === 'partial-always' || scenario === 'partial-once' && message.method === 'session/new'
      if (scenario.startsWith('partial-') && sessionId !== 'native-cli') process.exit(51)
      const modes = incomplete || scenario === 'missing-auto' ? ['default', 'plan'] : ['default', 'auto', 'plan']
      send({ id: message.id, result: { ...message.method === 'session/new' ? { sessionId } : scenario === 'resume-invalid-id' ? { sessionId: '' } : {},
        ...scenario === 'empty-modes' ? {} : { modes: { currentModeId: 'default', availableModes: modes.map(id => ({ id, name: id })) } },
        models: { availableModels: incomplete ? [] : [{ modelId: 'fixture' }],
          ...(scenario === 'translation' && { currentModelId: 'gemini-acp-default' }) }, configOptions } })
    } else if (message.method === 'session/set_mode') {
      mode = p.modeId
      if (scenario.startsWith('partial-') && mode !== 'auto') process.exit(52)
      if (scenario.startsWith('permission-') && mode !== (full ? 'auto' : scenario === 'permission-ask' ? 'default' : 'auto')) process.exit(22)
      send({ id: message.id, result: {} })
    } else if (message.method === 'session/set_model') { model = p.modelId; send({ id: message.id, result: {} }) }
    else if (message.method === 'session/set_config_option') {
      effort = p.value
      send({ id: message.id, result: { configOptions: configOptions.map(o => ({ ...o, currentValue: effort })) } })
    } else if (message.method === 'session/prompt') {
      audit('prompt')
      if (scenario === 'guided-edit') {
        if (++prompts === 1) { promptId = message.id; return }
        if (prompts !== 2 || p.prompt[0].text !== 'status?' || mode !== 'default') process.exit(63)
        send({ id: promptId, result: { stopReason: 'end_turn' } })
        promptId = message.id
        update({ sessionUpdate: 'agent_message_chunk', messageId: 'interim', content: { type: 'text', text: '正在核对。' } })
        setTimeout(() => {
          const toolCall = { toolCallId: 'edit-local', name: 'edit_file', kind: 'edit', status: 'pending' }
          update({ sessionUpdate: 'tool_call', ...toolCall })
          send({ id: 'approve-edit', method: 'session/request_permission', params: { sessionId, toolCall,
            options: [{ optionId: 'one', kind: 'allow_once' }, { optionId: 'never', kind: 'reject_once' }] } })
        }, 100)
        return
      }
      if (scenario === 'translation') {
        promptId = message.id
        const thought = text => update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text },
          encryptedContent: 'must-not-appear' })
        for (const text of ['Checking the ', 'file password=priva', 'te-value']) thought(text)
        update({ sessionUpdate: 'tool_call', toolCallId: 'read', kind: 'read', title: 'Inspect',
          rawInput: { path: 'private-args' }, rawOutput: { text: 'private-output' } })
        thought('I will inspect again.')
        finish('{"state":"ready","summary":"final reply"}')
        return
      }
      if (scenario === 'long-chat') {
        promptId = message.id
        finish(JSON.stringify({ response: { title: '长回复', reply: '中文🙂'.repeat(11000) + '末尾' } }))
        return
      }
      if (scenario === 'meeting-image') {
        if (mode !== 'plan' || p.prompt[1]?.type !== 'image' || p.prompt[1]?.data !== 'aW1hZ2U=') process.exit(59)
        promptId = message.id
        finish('{"reply":"ready"}')
        return
      }
      if (scenario.startsWith('investigate-')) {
        if (mode !== 'plan') process.exit(56)
        promptId = message.id
        if (scenario === 'investigate-drift') update({ sessionUpdate: 'tool_call', toolCallId: 'forbidden', kind: 'execute' })
        finish('{"state":"ready"}')
        return
      }
      if (scenario.startsWith('natural-')) {
        if (++prompts === 1) { promptId = message.id; return }
        if (prompts !== 2 || p.prompt[0].text !== '你在干什么？') process.exit(53)
        if (scenario !== 'natural-lost') send({ id: message.id, result: { stopReason: 'end_turn' } })
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' } })
        for (const text of ['正在', '排查。']) update({ sessionUpdate: 'agent_message_chunk', messageId: 'step-80', content: { type: 'text', text } })
        if (scenario === 'natural-boundary') {
          update({ sessionUpdate: 'agent_message_chunk', messageId: 'step-81', content: { type: 'text', text: '{"state":"ready","summary":"done"}' } })
          send({ id: promptId, result: { stopReason: 'end_turn' } })
          return
        }
        if (scenario !== 'natural-only') update({ sessionUpdate: 'tool_call', toolCallId: 'read', kind: 'read', title: 'Check', rawInput: { text: 'private tool argument' } })
        finish(scenario === 'natural-only' ? '' : '{"state":"ready","summary":"done"}')
        return
      }
      if (scenario === 'unsupported-client') { send({ id: 'unsupported', method: 'fs/read_text_file', params: { sessionId, path: 'private' } }); return }
      if (scenario.startsWith('multiple-')) {
        const first = JSON.stringify({ reply: 'before: {"quoted":"}"}', forward: null, control: 'resume', values: [0, null] })
        const last = JSON.stringify({ reply: 'after: {"quoted":"\\"}"}', forward: null, control: 'pause', values: [0, null] })
        const chunk = text => { for (const character of text) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: character } }) }
        if (++prompts === 1) {
          promptId = message.id; chunk(first + '\n\n')
          if (scenario === 'multiple-unguided') { chunk(last); send({ id: promptId, result: { stopReason: 'end_turn' } }) }
        } else {
          chunk('<agents-message>' + JSON.stringify({ action: 'emit_user_message', id: 'guided', reply_to_input_id: 'steer-input', text: '收到补充。', completes_input: true }) + '</agents-message>\n\n')
          chunk(scenario === 'multiple-incomplete' ? last.slice(0, -1) : scenario === 'multiple-invalid' ? '{"reply":"missing fields"}' : last)
          send({ id: message.id, ...scenario === 'multiple-rejected' ? { error: { code: -32603, message: 'rejected' } } : { result: { stopReason: 'end_turn' } } })
          send({ id: promptId, result: { stopReason: 'end_turn' } })
        }
        return
      }
      if (scenario === 'intermediate' || scenario === 'intermediate-quoted') {
        promptId = message.id
        const frame = '<agents-message>' + JSON.stringify({ action: 'emit_user_message', id: 'hello', reply_to_input_id: 'steer-input', text: '你好。', completes_input: true }) + '</agents-message>'
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: frame.replace('hello', 'private-thought') } })
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: frame.slice(0, 14) } })
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: frame.slice(14) } })
        update({ sessionUpdate: 'tool_call', toolCallId: 'read-after-hello', kind: 'read', title: 'Continue reading', rawInput: { text: frame.replace('hello', 'tool-argument') } })
        setTimeout(() => finish(JSON.stringify({ state: 'ready', summary: scenario === 'intermediate-quoted' ? '报告引用 `<agents-message>`：' + frame + '\n结束标记 </agents-message>。' : 'original task continued' })), 80)
        return
      }
      if (scenario === 'guidance') {
        if (p.sessionId !== sessionId) process.exit(40)
        prompts++
        if (prompts === 1) {
          promptId = message.id
          setTimeout(() => finish(JSON.stringify({ state: 'ready', summary: guidedText || 'initial', prompts, pid: process.pid })), 150)
        } else {
          guidedText = p.prompt[0].text
          send({ id: message.id, result: { stopReason: 'end_turn' } })
        }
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
      if (scenario !== 'read-only') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'read-1', name: 'read_file', kind: 'read', title: 'Read fixture', status: 'in_progress' })
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed', rawOutput: 'synthetic read' })
      }
      if (scenario === 'worker-agent-event') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'agent-1', kind: 'other', name: 'invoke_subagent', title: 'Ask member' })
        return
      }
      if (['approval', 'denied', 'denied-sensitive', 'missing-once', 'cancel', 'foreign-permission', 'read-only', 'worker-agent-request', 'worker-read'].includes(scenario)) {
        if (scenario === 'approval') update({ sessionUpdate: 'tool_call', toolCallId: 'command-1', name: 'run_command',
          kind: 'execute', status: 'pending', rawInput: { CommandLine: 'Write-Output fixture' } })
        audit('permission-request')
        send({ id: 'permission-1', method: 'session/request_permission', params: {
          sessionId: scenario === 'foreign-permission' ? 'wrong' : sessionId,
          toolCall: { toolCallId: 'command-1', kind: 'execute', title: 'Inspect fixture',
            ...scenario === 'worker-agent-request' ? { name: 'invoke_subagent' } : scenario === 'worker-read' ? { name: 'run_command', title: 'Inspect invoke_subagent' } : {},
            rawInput: { CommandLine: scenario === 'worker-read' ? 'Write-Output invoke_subagent' : 'Write-Output fixture', Cwd: p.cwd,
            ...scenario === 'denied-sensitive' ? { password: 'synthetic-sensitive-value' } : {} } },
          options: [{ optionId: 'persist-all', kind: 'allow_always', name: 'Always' },
            ...scenario === 'missing-once' ? [] : [{ optionId: 'one-operation', kind: 'allow_once', name: 'Once' }],
            { optionId: 'no', kind: 'reject_once', name: 'Reject' }] } })
      } else finish(scenario === 'invalid-answer' ? 'plain text' : '{"state":"ready","summary":"native CLI verified"}')
    } else if (scenario === 'guided-edit' && message.id === 'approve-edit') {
      if (message.result?.outcome?.optionId !== 'one' || readFileSync('fixture.txt', 'utf8') !== 'before') process.exit(64)
      appendFileSync('fixture.txt', '+after')
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'edit-local', status: 'completed' })
      finish('{"state":"ready","summary":"updated"}')
    } else if (message.id === 'permission-1') {
      const accepted = message.result?.outcome?.outcome === 'selected' && message.result.outcome.optionId === 'one-operation'
      audit(accepted ? 'allow-once' : 'rejected')
      if (accepted) audit('synthetic-operation')
      if (message.result?.outcome?.optionId === 'persist-all') process.exit(26)
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'command-1', status: accepted ? 'completed' : 'failed' })
      finish(accepted ? '{"state":"ready","summary":"approved command completed"}' : 'Permission denied; verification incomplete.')
    }
  })
}
