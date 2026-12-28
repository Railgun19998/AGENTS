import { createInterface } from 'node:readline'
const runtime = process.argv[2], scenario = process.argv[3], args = process.argv.slice(4)
if (runtime === 'agy') {
  if (args.includes('--print') || args.includes('--version')) process.exit(57)
  const { serveAgy } = await import('./agy-acp-server.mjs')
  serveAgy(scenario, args)
} else {
if (scenario === 'single-agent' && (!args.includes('--disallowedTools') || !['Agent', 'Task', 'TeamCreate'].every(tool => args.includes(tool)))) process.exit(30)
const send = event => process.stdout.write(`${JSON.stringify(scenario === 'offline-resume' && event.session_id ? { ...event, session_id: 'previous-thread' } : event)}\n`)
if (scenario !== 'permission-full' && args.some(arg => arg.includes('skip-permissions') || arg === 'bypassPermissions')) process.exit(2)
if (scenario.startsWith('permission-')) {
  const mode = scenario.slice('permission-'.length), full = mode === 'full'
  if (runtime === 'claude' && args[args.indexOf('--permission-mode') + 1] !== ({ ask: 'default', auto: 'auto', full: 'bypassPermissions' })[mode]) process.exit(9)
  if (args.includes('--dangerously-skip-permissions') !== full) process.exit(11)
}
if (scenario.endsWith('-model') && args[args.indexOf('--model') + 1] !== (scenario === 'selected-model' ? 'agent-model' : 'runtime-model')) process.exit(4)
if (scenario === 'effort' && args[args.indexOf('--effort') + 1] !== 'high') process.exit(5)
let originalUuid
createInterface({ input: process.stdin }).on('line', line => {
  const input = JSON.parse(line)
  if (scenario === 'resume-echo') {
    send(input)
    send({ type: 'result', subtype: 'success', structured_output: { state: 'ready', summary: 'echoed' } })
    return
  }
  if (input.type === 'control_response') {
    if (['single-agent-question', 'controller-question', 'worker-question', 'offline-question', 'question-cancel'].includes(scenario)) {
      if (scenario === 'question-cancel' ? input.response.response.behavior !== 'deny'
        : input.response.response.updatedInput?.answers?.['Which fixture?'] !== (scenario === 'worker-question' ? 'First, Second' : 'First')) process.exit(34)
      send({ type: 'result', session_id: 'native-cli', subtype: 'success', structured_output: { response: { title: '已答复', reply: '收到用户选择。' } } }); return
    }
    if (scenario === 'single-agent-attempt') {
      if (input.response.response.behavior !== 'deny') process.exit(33)
      send({ type: 'result', session_id: 'native-cli', subtype: 'success', structured_output: {}, permission_denials: [{ tool_name: 'Agent' }] }); return
    }
    if (input.response.request_id !== 'permission-control' || input.response.response.behavior !== 'allow') process.exit(12)
    send({ type: 'result', session_id: 'native-cli', subtype: 'success', is_error: false, structured_output: { state: 'ready', summary: 'permission answered' } }); return
  }
  if (scenario === 'image' && (input.message.content?.[1]?.source?.type !== 'base64' || input.message.content[1].source.data !== 'aW1hZ2U=')) process.exit(6)
  if (scenario.startsWith('controller-')) {
    if (args[args.indexOf('--tools') + 1] !== 'AskUserQuestion' || !args.includes('--strict-mcp-config')
      || args[args.indexOf('--permission-prompt-tool') + 1] !== 'stdio') process.exit(67)
    send({ type: 'system', subtype: 'init', session_id: 'native-cli', tools: ['AskUserQuestion', 'StructuredOutput'], mcp_servers: [], permissionMode: 'default' })
    send({ type: 'control_request', request_id: 'ask', request: { subtype: 'can_use_tool', tool_name: scenario === 'controller-question' ? 'AskUserQuestion' : 'Bash',
      input: { questions: [{ question: 'Which fixture?', options: [{ label: 'First' }] }] } } })
    return
  }
  if (scenario.startsWith('guidance')) {
    if (originalUuid) {
      if (input.session_id !== 'native-cli' || !args.includes('--replay-user-messages')) process.exit(41)
      if (scenario !== 'guidance-no-ack') send({ ...input, session_id: scenario === 'guidance-foreign' ? 'other-session' : 'native-cli' })
      if (scenario === 'guidance-text') send({ type: 'assistant', session_id: 'native-cli', message: { id: 'claude-note',
        content: [{ type: 'text', text: '收到。' }, { type: 'tool_use', name: 'Read', input: { path: 'private-path' } }] } })
      send({ type: 'result', session_id: 'native-cli', subtype: 'success',
        user_message_uuids: scenario === 'guidance-no-ack' ? [originalUuid] : [originalUuid, input.uuid],
        structured_output: { state: 'ready', summary: input.message.content, pid: process.pid } })
    } else {
      originalUuid = input.uuid
      send({ type: 'system', subtype: 'init', session_id: 'native-cli', tools: ['Read'], mcp_servers: [], permissionMode: args[args.indexOf('--permission-mode') + 1] })
    }
    return
  }
  if (scenario === 'peer-answer') {
    if (args[args.indexOf('--tools') + 1] !== '' || !args.includes('--strict-mcp-config') || !args.includes('--setting-sources=')
      || args[args.indexOf('--resume') + 1] !== 'native-cli' || args[args.indexOf('--permission-mode') + 1] !== 'dontAsk') process.exit(68)
    send({ type: 'system', subtype: 'init', session_id: 'native-cli', tools: ['StructuredOutput'], mcp_servers: [], permissionMode: 'dontAsk' })
    send({ type: 'result', uuid: 'answer', session_id: 'native-cli', subtype: 'success', structured_output: { answer: '字段为数组。' } })
    return
  }
  if (scenario === 'text-only' || scenario === 'text-image' || scenario === 'planning-host-action') {
    if (args[args.indexOf('--tools') + 1] !== '' || !args.includes('--strict-mcp-config') || !args.includes('--setting-sources=')) process.exit(42)
    if (scenario === 'text-image' && (input.message.content.length !== 4 || input.message.content.slice(1).some(block => block.source?.type !== 'base64'
      || block.source.media_type !== 'image/png') || input.message.content[1].source.data !== 'aW1hZ2U=')) process.exit(43)
    send({ type: 'system', subtype: 'init', session_id: 'native-cli', tools: ['StructuredOutput'], mcp_servers: [], permissionMode: 'dontAsk' })
    if (scenario === 'planning-host-action') {
      const instructions = args[args.indexOf('--append-system-prompt') + 1], variants = JSON.parse(args[args.indexOf('--json-schema') + 1]).properties.response.anyOf
      if (!instructions.includes('宿主结构化动作') || !instructions.includes('规划联网搜索')
        || JSON.stringify(variants).includes('project_read') || !['planning_web_search'].every(action => variants.some(branch => branch.properties?.action?.const === action))
        || args[args.indexOf('--model') + 1] !== 'selected-vision-model' || args[args.indexOf('--effort') + 1] !== 'high') process.exit(44)
      const content = typeof input.message.content === 'string' ? input.message.content : input.message.content[0].text
      send({ type: 'result', session_id: 'native-cli', subtype: 'success', structured_output: { response: content.includes('"phase":"web"')
        ? { action: 'planning_web_search', query: 'public docs' } : { action: 'planning_web_search', query: 'initial reference' } } }); return
    }
    send({ type: 'result', session_id: 'native-cli', subtype: 'success', structured_output: { reply: 'tool-free text' } }); return
  }
    const offline = scenario.startsWith('offline'), tools = offline ? args[args.indexOf('--tools') + 1].split(',') : ['Read', 'Edit', 'Bash']
    if (!args.includes('--append-system-prompt') || !scenario.startsWith('permission-') && !args.includes(offline ? 'dontAsk' : 'default')) process.exit(3)
    if (offline && (!args.includes('--strict-mcp-config') || !args.includes('--no-chrome') || !args.includes('--settings')
      || !args.includes('--setting-sources=') || tools.some(tool => ['Bash', 'WebFetch', 'WebSearch'].includes(tool)))) process.exit(7)
    if (scenario === 'offline-resume' && !args.includes('--resume')) process.exit(8)
    if (scenario !== 'offline-no-init') send({ type: 'system', subtype: 'init', session_id: 'native-cli',
      tools: scenario === 'offline-unsafe-init' ? [...tools, 'Bash'] : tools,
      permissionMode: offline ? 'dontAsk' : args[args.indexOf('--permission-mode') + 1], mcp_servers: scenario === 'offline-mcp' ? [{ name: 'unexpected' }] : [] })
    if (scenario === 'long-chat') {
      send({ type: 'result', session_id: 'native-cli', subtype: 'success',
        structured_output: { response: { title: '长回复', reply: '中文🙂'.repeat(11000) + '末尾' } } })
      return
    }
    if (scenario === 'control') { send({ type: 'control_request', request_id: 'permission-control', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'controlled' } } }); return }
    if (scenario === 'peer-standalone') {
      const block = { type: 'text', text: '@backend 字段是什么？' }
      for (const [id, content] of [['mixed', [block, { type: 'tool_use', name: 'Read' }]], ['thought', [{ type: 'thinking', thinking: block.text }]],
        ['child', [block]], ['ok', [block]], ['ok', [block]]])
        send({ type: 'assistant', session_id: 'native-cli', parent_tool_use_id: id === 'child' ? 'sub' : null, message: { id, content } })
      send({ type: 'result', session_id: 'native-cli', subtype: 'success', structured_output: { state: 'ready', summary: block.text } })
      return
    }
    if (scenario === 'intermediate') {
      const text = '<agents-message>' + JSON.stringify({ action: 'emit_user_message', id: 'hello', reply_to_input_id: 'root', text: '你好。', completes_input: false }) + '</agents-message>'
      send({ type: 'assistant', session_id: 'native-cli', message: { id: 'hello-message', content: [{ type: 'thinking', thinking: text.replace('hello', 'private') }, { type: 'text', text }] } })
      setTimeout(() => send({ type: 'result', session_id: 'native-cli', subtype: 'success', is_error: false, structured_output: { reply: 'final result' } }), 80)
      return
    }
  if (scenario === 'single-agent-attempt') { send({ type: 'control_request', request_id: 'permission-control', request: { subtype: 'can_use_tool', tool_name: 'Agent', input: { prompt: 'must never run' } } }); return }
  if (['single-agent-question', 'worker-question', 'offline-question', 'question-cancel'].includes(scenario)) {
    if (args[args.indexOf('--permission-prompt-tool') + 1] !== 'stdio' || offline && !tools.includes('AskUserQuestion')) process.exit(67)
    send({ type: 'control_request', request_id: 'question-control', request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion',
      input: { questions: [{ question: 'Which fixture?', options: [{ label: 'First' }, { label: 'Second' }], multiSelect: scenario === 'worker-question' }] } } }); return }
    if (scenario === 'token-usage') {
      for (let i = 0; i < 2; i++) send({ type: 'assistant', session_id: 'native-cli', message: { id: 'same-message',
        usage: { input_tokens: 20, output_tokens: 10, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 } } })
    }
    send({ type: 'assistant', session_id: 'native-cli', message: { content: [{ type: 'tool_use', name: offline && scenario !== 'offline-unsafe-call' ? 'Read' : 'Bash', input: { command: 'echo test' } }] } })
    send({ type: 'result', session_id: 'native-cli', subtype: 'success', is_error: false, structured_output: { state: 'ready', summary: 'native CLI verified' },
      ...scenario === 'token-usage' ? { usage: { input_tokens: 40, output_tokens: 20, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
        modelUsage: { chosen: { contextWindow: 200000 } } } : {},
      permission_denials: scenario === 'denied' ? [{ tool_name: 'Bash' }] : [] })
})
}
