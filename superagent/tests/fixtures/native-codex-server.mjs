/** Contract test double, never a model. Emits real framing and optional approval requests. */
import { createInterface } from 'node:readline'
import { appendFileSync, writeFileSync } from 'node:fs'
const scenario = process.argv[2]
const permissionScenario = scenario.startsWith('permission-')
const workerSchema = scenario.startsWith('worker-schema-')
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`)
let directory = '', answer = false, attachmentEnvelope = false, responseEnvelope = false
const strictSchema = schema => !schema || typeof schema !== 'object' || !schema.oneOf
  && (!schema.properties || schema.additionalProperties === false && Object.keys(schema.properties).every(key => schema.required?.includes(key)))
  && Object.values(schema).every(strictSchema)
const finish = () => {
  if (!attachmentEnvelope) {
    writeFileSync(`${directory}/native-result.txt`, 'native tool output')
    send({ method: 'item/completed', params: { threadId: 'native-thread', item: { id: 'tool', type: 'commandExecution', command: 'fixture-command', exitCode: 0 } } })
  }
  if (attachmentEnvelope) {
    send({ method: 'item/completed', params: { threadId: 'native-thread', item: { id: 'reply', type: 'agentMessage', phase: 'final_answer', text: JSON.stringify({ response: { state: 'ready', summary: '原工具已完成，附件批次已读取。' }, attachment_notes: [], attachment_handoff: '保留前一阶段工具结果，不重跑。' }) } } })
    send({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'native-turn', status: 'completed', items: [] } } }); return
  }
  const output = scenario === 'single-agent-schema'
    ? { response: { title: '完成', reply: '原生工具已完成。', blocks: null } } : { state: 'ready', summary: '工具执行并检查完成', ...workerSchema ? {
      blocks: scenario === 'worker-schema-null' ? null : [
        { type: 'file', source: 'native-result.txt', name: '结果.txt' },
        { type: 'chart', chart_type: 'bar', title: '实测数据', labels: ['零值', '未测试'], series: [{ name: '强度', values: [0, null] }] },
      ],
    } : {} }
  send({ method: 'item/completed', params: { threadId: 'native-thread', item: { id: 'reply', type: 'agentMessage', phase: 'final_answer',
    text: JSON.stringify(responseEnvelope && scenario !== 'single-agent-schema' ? { response: output } : output) } } })
  send({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'native-turn', status: 'completed', items: [] } } })
}
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  if (scenario === 'no-turn-ack' && method === 'turn/start') return
  if (scenario.startsWith('steer')) appendFileSync(`${process.cwd()}/protocol.jsonl`, JSON.stringify({ pid: process.pid, id, method, params, result }) + '\n')
  if (method === 'initialize') send({ id, result: {} })
  if (method === 'model/list') send({ id, result: { data: [{ model: 'fixture', isDefault: true, inputModalities: ['text', 'image'] }] } })
  // Both chat routes use host-owned workspace reservations. Codex implicitly
  // includes cwd in workspaceWrite and may omit it from the returned roots.
  if (scenario === 'long-chat' || scenario === 'long-chat-text') {
    const flags = ['features.hooks=false', 'features.apps=false', 'features.plugins=false', 'features.remote_plugin=false',
      'features.multi_agent=false', 'notify=[]', ...process.platform === 'win32' ? ['windows.sandbox=unelevated'] : []]
    const noRoots = roots => Array.isArray(roots) && roots.length === 0
    if (method === 'config/read') {
      if (params.cwd !== process.cwd() || !flags.every(flag => process.argv.includes(flag))) process.exit(47)
      const windows = { sandbox: 'unelevated' }
      send({ id, result: { config: { windows, mcp_servers: { original: {} }, plugins: { original: {} } },
        ...params.includeLayers ? { layers: [{ name: { type: 'sessionFlags' }, config: { windows } }] } : {} } })
      return
    }
    if (method === 'thread/start' || method === 'thread/resume') {
      const cfg = params.config, scope = cfg?.sandbox_workspace_write
      if (params.cwd !== process.cwd() || params.sandbox !== 'read-only' || params.approvalPolicy !== 'never' ||
          params.approvalsReviewer !== 'user' || params.ephemeral || params.baseInstructions ||
          (scenario === 'long-chat-text' ? !params.developerInstructions?.includes('本轮明确开放的宿主工具') ||
            !params.dynamicTools?.some(tool => tool.name === 'agents_skills') ||
            params.dynamicTools.some(tool => ['agents_display', 'agents_install_skill', 'agents_uninstall_skill'].includes(tool.name))
            : !params.developerInstructions?.includes('原生工具')) ||
          cfg?.features?.shell_tool === false || cfg?.features?.apply_patch_freeform === false || cfg?.web_search !== 'disabled' ||
          cfg?.features?.apps !== false || cfg?.features?.hooks !== false || cfg?.features?.multi_agent !== false ||
          cfg?.mcp_servers?.original?.enabled !== false || cfg?.plugins?.original?.enabled !== false ||
          !noRoots(scope?.writable_roots) || scope.network_access !== false || scope.exclude_tmpdir_env_var !== true ||
          scope.exclude_slash_tmp !== true) process.exit(48)
      directory = params.cwd
      send({ id, result: { thread: { id: 'native-thread' }, cwd: directory, approvalPolicy: 'never', approvalsReviewer: 'user',
        sandbox: { type: 'readOnly', networkAccess: false } } })
      return
    }
    if (method === 'turn/start') {
      const policy = params.sandboxPolicy
      if (!directory || params.cwd !== directory || params.approvalPolicy !== 'never' || policy?.type !== 'readOnly' ||
          policy.writableRoots !== undefined || policy.networkAccess !== false) process.exit(49)
    }
  }
  if (method === 'config/read') send({ id, result: { config: { mcp_servers: { original: {} }, plugins: { original: {} } } } })
  if (method === 'thread/start' || method === 'thread/resume') {
    if (method === 'thread/resume' && scenario === 'missing-thread') {
      send({ id, error: { code: -32600, message: 'no rollout found for thread id ' + params.threadId } })
      return
    }
    directory = params.cwd
    if (scenario === 'single-agent' && (params.config?.features?.multi_agent !== false || params.config.mcp_servers || params.config.plugins || params.config.web_search === 'disabled')) process.exit(35)
    if (permissionScenario) {
      if (params.sandbox !== 'workspace-write' || params.approvalPolicy !== 'on-request' || params.approvalsReviewer !== 'user') { send({ id, error: { code: -32003 } }); return }
      send({ id, result: { thread: { id: 'native-thread' }, approvalPolicy: params.approvalPolicy,
        approvalsReviewer: scenario === 'permission-auto-unsupported' ? 'auto_review' : params.approvalsReviewer,
        sandbox: { type: 'workspaceWrite' } } }); return
    }
    answer = scenario === 'native-input' && params.config?.features?.hooks === false
    if (answer && (params.config.features.apply_patch_freeform !== false || params.config.web_search !== 'disabled' ||
      params.config.features.multi_agent !== false || params.config.mcp_servers.original.enabled !== false)) process.exit(45)
    if ((scenario === 'online' && params.config) || params.config?.features?.shell_tool === false || (!answer && params.config?.features?.apply_patch_freeform === false) || params.baseInstructions || params.ephemeral || params.approvalPolicy !== 'on-request' || !params.developerInstructions.includes('原生工具'))
      send({ id, error: { code: -32001 } })
    else send({ id, result: { thread: { id: 'native-thread' }, approvalPolicy: 'on-request', sandbox: { type: params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite' } } })
  }
  if (method === 'turn/start') {
    if (answer && (params.approvalPolicy !== 'never' || params.sandboxPolicy?.type !== 'readOnly' || params.sandboxPolicy.networkAccess !== false)) process.exit(46)
    attachmentEnvelope = !!params.outputSchema?.properties?.attachment_notes
    responseEnvelope = !!params.outputSchema?.properties?.response
    const response = params.outputSchema?.properties?.response
    const report = response?.anyOf?.find(branch => branch.properties?.blocks) ?? response ?? params.outputSchema
    if (scenario === 'long-chat' || scenario === 'long-chat-text') {
      const plain = scenario === 'long-chat-text'
      if (plain ? params.outputSchema != null : report?.properties?.reply?.type !== 'string' || !report.required.includes('reply')) process.exit(36)
      const answer = { response: { title: '长回复', reply: '中文🙂'.repeat(11000) + '末尾', blocks: null } }
      send({ id, result: { turn: { id: 'native-turn' } } })
      send({ method: 'turn/completed', params: { threadId: 'native-thread', turn: { id: 'native-turn', status: 'completed',
        items: [{ id: 'reply', type: 'agentMessage', phase: 'final_answer', text: plain ? answer.response.reply : JSON.stringify(answer) }] } } })
      return
    }
    if (workerSchema && (!strictSchema(params.outputSchema) || !report.properties.blocks.anyOf?.some(item => item.type === 'null'))) process.exit(36)
    if (scenario === 'single-agent-schema') {
      const output = params.outputSchema.properties.response
      if (!output.required.includes('blocks') || !output.properties.blocks.anyOf.some(item => item.type === 'null') || JSON.stringify(output).includes('"oneOf"')) process.exit(36)
    }
    if (permissionScenario && params.approvalsReviewer !== 'user') { send({ id, error: { code: -32004 } }); return }
    if (params.sandboxPolicy.type === 'workspaceWrite' && (params.sandboxPolicy.writableRoots[0] !== directory || params.sandboxPolicy.networkAccess !== ['online', 'single-agent', 'single-agent-schema', 'permission-full'].includes(scenario))) { send({ id, error: { code: -32002 } }); return }
    send({ id, result: { turn: { id: 'native-turn' } } })
    if (attachmentEnvelope) { finish(); return }
    if (scenario === 'peer-standalone') {
      for (const [id, phase, turnId] of [['past', 'commentary', 'old'], ['unknown', 'commentary'], ['other', 'status', 'native-turn'],
        ['ok', 'commentary', 'native-turn'], ['ok', 'commentary', 'native-turn'], ['end', 'final_answer', 'native-turn']])
        send({ method: 'item/completed', params: { threadId: 'native-thread', turnId, item: { type: 'agentMessage', id, phase, text: '@backend 字段是什么？' } } })
      finish()
      return
    }
    if (scenario === 'native-input') {
      if (!process.argv.includes('features.default_mode_request_user_input=true')) process.exit(44)
      send({ id: 903, method: 'item/tool/requestUserInput', params: { threadId: 'native-thread', turnId: 'native-turn', itemId: 'ask',
        isBlocking: true, questions: [{ id: 'file', header: 'Filename', question: 'Output file?', options: null }] } })
      return
    }
    if (scenario === 'worker-agent-event') {
      send({ method: 'item/started', params: { threadId: 'native-thread', item: { id: 'delegation', type: 'collabAgentToolCall', tool: 'spawnAgent' } } })
      return
    }
    send({ method: 'item/started', params: { threadId: 'native-thread', item: { id: 'tool', type: 'commandExecution', command: 'fixture-command' } } })
    if (scenario === 'hang' || scenario.startsWith('steer')) return
    if (scenario === 'approval') send({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: 'native-thread', turnId: 'native-turn', command: 'fixture-command' } })
    else finish()
  }
  if (method === 'turn/steer') {
    if (params.threadId !== 'native-thread' || params.expectedTurnId !== 'native-turn') { send({ id, error: { code: -32001 } }); return }
    if (scenario === 'steer-rejected') { send({ id, error: { code: -32001 } }); finish(); return }
    if (scenario === 'steer-lost') return
    if (scenario === 'steer-disconnect') { process.exit(0); return }
    if (scenario === 'steer-commentary' || scenario === 'steer-commentary-then-progress') {
      send({ id, result: { turnId: 'native-turn' } })
      const params = { threadId: 'native-thread', turnId: 'native-turn',
        item: { id: 'note', type: 'agentMessage', phase: 'commentary', text: '正在比对数据。' } }
      send({ method: 'item/completed', params })
      send({ method: 'item/completed', params })
      if (scenario === 'steer-commentary-then-progress') {
        send({ method: 'item/completed', params: { threadId: 'native-thread', turnId: 'native-turn',
          item: { id: 'note-2', type: 'agentMessage', phase: 'commentary', text: '继续执行后续校验。' } } })
      }
      finish()
      return
    }
    if (scenario === 'steer-approval') {
      send({ id, result: { turnId: 'native-turn' } })
      send({ id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: 'native-thread', turnId: 'native-turn', command: 'fixture-command' } })
      return
    }
    // Delay the receipt to exercise concurrent HTTP retries before native acknowledgement.
    setTimeout(() => { send({ id, result: { turnId: 'native-turn' } }); setTimeout(finish, 30) }, 30)
  }
  if (id === 900 && result?.decision === 'accept') finish()
  if (id === 903 && result?.answers?.file?.answers?.[0] === 'fixture.md') finish()
})
