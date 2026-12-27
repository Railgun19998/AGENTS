/** Framing-only double for scoped investigation and stale App Server tool requests. */
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
const scenario = process.argv[2]
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n')
const formal = scenario.startsWith('formal')
const command = scenario.startsWith('command-')
const forced = process.argv.includes('windows.sandbox=unelevated')
const threadId = formal ? 'formal-thread' : randomUUID(), turnId = randomUUID()
const event = (method, params) => emit({ method, params: { threadId, turnId, ...params } })
const finish = (value, extra = []) => {
  const item = { type: 'agentMessage', id: 'answer', phase: 'final_answer', text: JSON.stringify(value) }
  event('turn/completed', { turn: { id: turnId, status: 'completed', items: [...extra, item] } })
}
let task, tool
const call = (name, args) => {
  tool = { id: 'tool1', type: 'dynamicToolCall', tool: name, arguments: args, namespace: null, status: 'inProgress' }
  event('item/started', { item: tool })
  const params = { threadId, turnId, namespace: null, callId: tool.id, tool: name, arguments: args }
  if (scenario === 'foreign') params.turnId = 'other-turn'
  emit({ id: 0, method: 'item/tool/call', params })
  if (scenario === 'repeated' || scenario === 'command-repeated') emit({ id: 42, method: 'item/tool/call', params })
  if (scenario === 'conflict') emit({ id: 42, method: 'item/tool/call', params: { ...params, arguments: { path: 'changed' } } })
  if (scenario === 'premature') finish({ accepted: true })
}
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  if (method === 'initialize') {
    if (!params.capabilities.experimentalApi) process.exit(2)
    emit({ id, result: {} })
  }
  if (method === 'config/read') {
    if (!command || scenario === 'command-off') emit({ id, result: { config: {} } })
    else {
      if (!params.includeLayers || params.cwd !== process.cwd()) process.exit(30)
      const configured = scenario === 'command-stronger' || scenario === 'command-downgrade'
      const Windows = sandbox => ({ windows: { sandbox } })
      const layers = [...forced ? [{ name: { type: 'sessionFlags' }, config: Windows('unelevated') }] : [],
        ...configured ? [{ name: { type: 'user' }, config: Windows('elevated') }] : []]
      emit({ id, result: { config: Windows(forced || scenario === 'command-downgrade' ? 'unelevated' : 'elevated'), layers } })
    }
  }
  if (method === 'command/exec') {
    if (!command || params.cwd !== process.cwd() || params.command.length !== 2 || params.command[1] !== 'APPROVED' ||
      !params.processId || params.sandboxPolicy.type !== 'readOnly' || params.sandboxPolicy.networkAccess !== false ||
      !params.timeoutMs || params.timeoutMs > 30000) process.exit(31)
    if (scenario === 'command-cancel') {
      event('item/agentMessage/delta', { itemId: 'cancel-now', delta: 'cancel' })
      return
    }
    if (scenario === 'command-unknown') { emit({ id, result: { stdout: 'fake' } }); return }
    emit({ id, result: { exitCode: 0, stdout: 'RECEIVED', stderr: '' } })
  }
  if (method === 'thread/start' || method === 'thread/resume') {
    const names = params.dynamicTools?.map(entry => entry.name) ?? []
    if (command !== names.includes('readonly_command') || forced !== (command && scenario !== 'command-stronger')) process.exit(32)
    if (scenario.startsWith('question-') && JSON.stringify(names.sort()) !== '["project_snapshot","request_user_input"]') process.exit(21)
    if (names.includes('delegate_agent') || params.developerInstructions.includes('delegate_agent')) process.exit(5)
    if (!formal) {
      if (!['features.plugins=false', 'features.remote_plugin=false', 'features.apps=false'].every(flag => process.argv.includes(flag)) ||
        process.env.GIT_ALLOW_PROTOCOL !== '' || process.env.GIT_TERMINAL_PROMPT !== '0') process.exit(17)
      if (!params.ephemeral || !params.isolatedDynamicTools || params.config || !params.baseInstructions ||
        !params.developerInstructions || params.environments.length || params.sandbox !== 'read-only' ||
        params.approvalPolicy !== 'never' || !names.includes('project_snapshot')) process.exit(3)
    } else if (params.config?.features.multi_agent !== false || params.sandbox !== 'workspace-write' ||
      params.approvalPolicy !== 'on-request' || names.length ||
      method === 'thread/resume' && params.threadId !== threadId) process.exit(4)
    emit({ id, result: { thread: { id: threadId, ephemeral: params.ephemeral }, model: 'fixture-model',
      isolatedDynamicTools: scenario === 'no-isolation' ? false : params.isolatedDynamicTools, approvalPolicy: params.approvalPolicy,
      sandbox: { type: params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', networkAccess: false } } })
  }
  if (method === 'turn/start') {
    task = params.input[0].text
    emit({ id, result: { turn: { id: turnId } } })
    if (command) {
      call('readonly_command', { command: 'Get-Location', ...scenario === 'command-malformed' ? { writes: true } : {} })
      return
    }
    if (scenario.startsWith('question-')) {
      call('request_user_input', { questions: [{ id: 'plan', question: 'Which project scope?' }] })
      return
    }
    if (scenario.startsWith('blocked-')) {
      const item = { id: 'unexpected', type: scenario.slice(8), kind: 'started', tool: 'spawnAgent', agentThreadId: 'unexpected' }
      if (item.type === 'collabAgentToolCall') finish({ accepted: true }, [item])
      else event('item/started', { item })
      return
    }
    if (scenario === 'formal') { finish({ summary: 'ready' }); return }
    if (scenario === 'formal-stale' || scenario === 'investigate-stale') {
      call('delegate_agent', { tasks: ['stale'] })
      return
    }
    if (scenario === 'cancel') return
    if (scenario === 'fabricated') {
      event('item/completed', { item: { id: 'orphan', type: 'dynamicToolCall', tool: 'project_snapshot', success: true } })
      return
    }
    call('project_snapshot', { path: task })
  }
  if (!method && id === 0) {
    if (scenario === 'command-missing') { finish({ accepted: true }); return }
    const status = scenario === 'command-unfinished' ? 'inProgress' : result.success ? 'completed' : 'failed'
    event('item/completed', { item: { ...tool, contentItems: result.contentItems, status, success: result.success } })
    const received = JSON.parse(result.contentItems[0].text)
    if (command) { finish({ summary: received.stdout === 'RECEIVED' ? 'verified' : received.error }); return }
    if (scenario === 'question-answer') { finish({ summary: received.answers.plan[0] }); return }
    event('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 8, outputTokens: 2, cachedInputTokens: 1 } } })
    finish({ summary: received.value })
  }
})
