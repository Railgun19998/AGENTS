/** Actual assembly and stdio capture on synthetic data; source baselines run in separate Node processes. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
const argument = name => process.argv.find(item => item.startsWith('--' + name + '='))?.slice(name.length + 3)
const source = resolve(argument('source') ?? '.'), label = argument('label') ?? 'final'
const evidence = resolve('.cache/candidates/native-context-envelope-2026-12-10'), output = resolve(argument('output') ?? join(evidence, 'payload-' + label + '.json'))
assert.ok(!existsSync(output), 'Audit output already exists; choose a new evidence name')
const directory = join(evidence, 'fixtures', 'audit-' + label); mkdirSync(directory, { recursive: true })
const load = file => import(pathToFileURL(join(source, file)).href)
const [{ Store }, { persistentReasoner }, { CodexReasoner }, { ClusterSettings }, { appendMemory }, { visibleReasoner }, { inspectionReasoner }, { nativeFileReasoner }] = await Promise.all([
  load('src/app/store.ts'), load('src/cluster/runtime-session.ts'), load('src/executor/adapters/codex-reasoner.ts'), load('src/cluster/configuration.ts'),
  load('src/cluster/memory-store.ts'), load('src/executor/adapters/visible-output.ts'), load('src/cluster/master-readonly.ts'), load('src/cluster/native-file-context.ts'),
])
const store = new Store(join(directory, 'synthetic.sqlite')), settings = new ClusterSettings(store)
const shared = settings.skills().items[0], agent = settings.resolveAgentSkills({ ...settings.agents()[0], id: 'orchestrator', role: 'orchestrator',
  runtime: 'codex_app_server', model: 'synthetic', skills: [], skill_ids: [shared.id], prompts: [], agent_md: '合成角色规则。保留来源、0、null 和单位。' })
const configuration = { agent, runtime: { version: 0, path: process.execPath, model: 'synthetic', api_key_env: '' }, input_id: 'input-one', prompt_purpose: 'task_message' }
store.cluster.groups.save({ id: 'audit-task', owner: 'synthetic-owner', title: 'synthetic', goal: 'synthetic', stage: 'planning', version: 1, trigger_id: 'audit', ticket_ids: [], created_at: '', updated_at: '' })
const recent = appendMemory(store.memory, { task_group_id: 'audit-task', scope: '@master', key: 'synthetic-tool', kind: 'discussion.native_tool', actor: 'host',
  at: '', trust: 'context', source_ids: [], content: JSON.stringify({ status: 'failed', call_id: 'audit-call', exit_code: 0, result: '1.2300 MPa; measured=0; untested=null; ERROR synthetic\n' + '合成长输出🙂 '.repeat(3000) }) })
const base = { purpose: 'task_message', goal: '核对合成任务原目标', message: 'current input', input_id: 'input-one', stage: 'running', available_controls: ['pause'],
  instruction: '固定说明一。'.repeat(100), reporting_instruction: '保留完整来源与单位。'.repeat(100), work_items: [{ id: 'work', report: '0 MPa; null; 1.2300; '.repeat(200) }],
  delivery: { files: ['synthetic/report.txt'], status: 'pending' }, current_plan: { steps: [{ id: 'work', acceptance: 'synthetic evidence' }] }, execution_scope: { tools: ['read'], permission_mode: 'ask' },
  project_memory: { content: '合成项目记忆。'.repeat(300) }, planning_web_capability: { actions: ['planning_web_search'] }, memory_context: { recent, summaries: [] },
  inspection_results: [{ result: 'first result' }], native_file_context: { files: [{ id: 'synthetic-file', sha256: 'a'.repeat(64), path: 'synthetic-source.txt' }], instruction: '路径索引不代表已读。', results: [{ text: '0/null' }], failures: [] } }
const schema = { type: 'object', additionalProperties: false, properties: { reply: { type: 'string' } }, required: ['reply'] }
const events = [], files = [], statePath = join(directory, 'protocol-state.json')
let scene = '', count = 0, outputs = []
const protocol = { supportsSteering: true, async run(role, input, schema, signal, config, session, observe) {
  const file = join(directory, 'wire-' + ++count + '.jsonl'), answer = outputs.shift() ?? { reply: 'synthetic report' }
  const record = { scene, call: count, runtime: config.agent.runtime, input_id: config.input_id, input, schema, file: relative(evidence, file).replaceAll('\\', '/') }
  events.push(record); files.push(file)
  const adapter = new CodexReasoner({ directory, binary: process.execPath, prefix: [resolve('tests/fixtures/native-context-audit-server.mjs'), file, statePath,
    Buffer.from(JSON.stringify(answer)).toString('base64')], timeout_ms: 5000 })
  try { const result = await adapter.run(role, input, schema, signal, config, session, observe); record.thread_id = result.thread_id; record.state = 'completed'; return result }
  catch (error) { record.state = 'failed'; record.error = error.message; throw error }
} }
const run = async (name, value, config = configuration, scope = 'audit-task:master', options = {}) => {
  scene = name; outputs = options.outputs ?? []
  let adapter = persistentReasoner(store, scope, protocol)
  if (options.combo) {
    adapter = nativeFileReasoner(store, 'audit-task', 'synthetic-owner', 'input-one', adapter)
    adapter = inspectionReasoner(adapter, undefined, { capability: { enabled: true }, execute: async () => ({ sources: [] }) })
    adapter = visibleReasoner(adapter)
    config = { ...config, visible_output: { input_id: config.input_id, emit() {} } }
  }
  try {
    const result = await adapter.run('orchestrator', JSON.stringify(value), options.schema ?? schema, new AbortController().signal, config,
      options.combo ? { directory, read_only: true, network_access: false, event() {}, request: async () => ({ decision: 'decline' }) } : undefined)
    if (options.expected) assert.deepEqual(result.output, options.expected)
    assert.ok(!options.fail, 'Expected synthetic failure')
  } catch (error) { if (!options.fail && label.startsWith('final')) throw error; events.at(-1).scenario_error = error.message }
}
try {
  await run('first', base)
  await run('same-thread', { ...base, message: 'follow-up' })
  await run('field-change', { ...base, message: 'changed field', instruction: '仅这一字段更新。' })
  const revoked = { ...base, message: 'revoked capability', work_items: [], execution_scope: null, project_memory: '' }; delete revoked.planning_web_capability; delete revoked.current_plan
  await run('revoke-clear', revoked)
  await run('result-append', { ...revoked, inspection_results: [...base.inspection_results, { result: 'new result' }], native_file_context: { ...base.native_file_context, results: [{ text: '0/null' }, { text: 'same content, new position' }] } })
  await run('result-modify-shorten', { ...revoked, inspection_results: [{ result: 'modified' }], native_file_context: { ...base.native_file_context, results: [] } })
  await run('new-input', base, { ...configuration, input_id: 'input-two' })
  await run('failed-change', { ...base, instruction: 'retry-required' }, configuration, 'audit-task:master', { fail: true, outputs: [{ audit_fail: true }] })
  await run('retry-change', { ...base, instruction: 'retry-required' })
  await run('rotated-thread-old-tools', base, { ...configuration, agent: { ...agent, model: 'synthetic-other' } })
  const sourceFile = { id: 'inline-source', name: 'source.txt', sha256: 'b'.repeat(64), bytes: 6, text: '0/null', data: 'MC9udWxs', kind: 'text', media_type: 'text/plain', created_at: '' }
  await run('attachment-first', base, { ...configuration, attachments: [sourceFile] }, 'audit-task:files')
  await run('attachment-same-new-request', base, { ...configuration, attachments: [sourceFile] }, 'audit-task:files')
  await run('attachment-changed-selection', base, { ...configuration, attachments: [{ ...sourceFile, selection: { text_start: 0, text_end: 1 } }] }, 'audit-task:files')
  for (const runtime of ['provider_api', 'local_api']) {
    const config = { ...configuration, agent: { ...agent, runtime } }
    await run(runtime + '-first', base, config, 'audit-task:' + runtime)
    await run(runtime + '-repeat', base, config, 'audit-task:' + runtime)
    assert.equal(events.at(-1).input, JSON.stringify(base))
  }
  const final = { response: 'business response', value: 0 }, business = { type: 'object', additionalProperties: false,
    properties: { response: { type: 'string' }, value: { type: 'number' } }, required: ['response', 'value'] }
  await run('multi-wrapper-business-response', { message: 'synthetic combination' }, configuration, 'audit-task:combo', {
    combo: true, schema: business, expected: final, outputs: [
      { action: 'emit_user_message', id: 'message', reply_to_input_id: 'input-one', text: 'synthetic intermediate', completes_input: false },
      { action: 'list_attachments', offset: 0 }, { action: 'planning_web_search', query: 'synthetic public reference' }, final,
    ] })
  const metrics = text => ({ utf8_bytes: Buffer.byteLength(text, 'utf8'), utf16_length: text.length })
  const category = key => key === 'memory' || key === 'memory_context' ? 'memory' : ['work_items', 'delivery', 'current_plan', 'execution_scope', 'goal'].includes(key) ? 'work_and_delivery'
    : key.endsWith('_capability') ? 'capabilities' : key.endsWith('_results') ? 'results' : key === 'native_file_context' ? 'file_context'
      : key.endsWith('_instruction') || key === 'instruction' || key === 'control_instructions' ? 'static_explanations' : key === 'native_context_delta' ? 'delta_contract' : 'current_input'
  const escaped = text => JSON.stringify(text).slice(1, -1)
  const rows = events.map(event => {
    const parts = []
    const add = (category, text) => { if (text) parts.push({ category, text }) }
    function string(text, kind) {
      const skill = 'Skill: ' + shared.name + '\n' + shared.content
      if (kind === 'static_rules' && text.includes(skill)) { const offset = text.indexOf(skill); add(kind, '"' + escaped(text.slice(0, offset))); add('parsed_shared_skill', escaped(skill)); add(kind, escaped(text.slice(offset + skill.length)) + '"'); return }
      if (kind === 'input') {
        try {
          const parsed = JSON.parse(event.input)
          if (text.startsWith(event.input)) {
            add('wire_metadata', '"' + escaped('{'))
            Object.entries(parsed).forEach(([key, value], index) => add(category(key), escaped((index ? ',' : '') + JSON.stringify(key) + ':' + JSON.stringify(value))))
            add('wire_metadata', escaped('}')); add('file_context', escaped(text.slice(event.input.length))); add('wire_metadata', '"'); return
          }
        } catch {}
      }
      add(kind === 'input' ? 'current_input' : kind, JSON.stringify(text))
    }
    function encode(value, path = [], inherited = 'wire_metadata') {
      let kind = path.at(-1) === 'outputSchema' ? 'schema' : ['developerInstructions', 'baseInstructions'].includes(path.at(-1)) ? 'static_rules'
        : path.join('/') === 'params/input/0/text' ? 'input' : path.includes('input') && path.includes('url') ? 'file_context' : inherited
      if (typeof value === 'string') return string(value, kind)
      if (Array.isArray(value)) { add(kind, '['); value.forEach((item, index) => { if (index) add(kind, ','); encode(item, [...path, String(index)], kind) }); add(kind, ']'); return }
      if (value && typeof value === 'object') { add(kind, '{'); Object.entries(value).forEach(([key, item], index) => { add(kind, (index ? ',' : '') + JSON.stringify(key) + ':'); encode(item, [...path, key], kind) }); add(kind, '}'); return }
      add(kind, JSON.stringify(value))
    }
    const wire = readFileSync(join(evidence, event.file), 'utf8')
    for (const line of wire.trimEnd().split('\n')) { encode(JSON.parse(line)); add('wire_metadata', '\n') }
    assert.equal(parts.map(item => item.text).join(''), wire, 'Wire partition must reproduce exact bytes including escapes and newlines')
    const totals = {}
    for (const part of parts) { totals[part.category] ??= { utf8_bytes: 0, utf16_length: 0 }; const size = metrics(part.text); totals[part.category].utf8_bytes += size.utf8_bytes; totals[part.category].utf16_length += size.utf16_length }
    assert.equal(Object.values(totals).reduce((n, item) => n + item.utf8_bytes, 0), Buffer.byteLength(wire))
    return { ...event, wire: metrics(wire), categories: totals, wire_sha256: createHash('sha256').update(wire).digest('hex'),
      input_sha256: createHash('sha256').update(event.input).digest('hex') }
  })
  const sourceFiles = ['src/cluster/runtime-session.ts', 'src/cluster/memory-store.ts', 'src/cluster/native-file-context.ts', 'src/cluster/master-readonly.ts',
    'src/executor/adapters/visible-output.ts', 'src/executor/adapters/codex-reasoner.ts', 'src/executor/adapters/agent-instructions.ts',
    'src/executor/adapters/host-envelope.ts', 'src/executor/adapters/output-format.ts', 'src/executor/adapters/native-session.ts', 'src/executor/adapters/agy-native.ts', 'src/executor/adapters/agy-reasoner.ts',
    'src/executor/adapters/agy-rule-cache.ts', 'src/cluster/native-context-delta.ts', 'src/cluster/tool-audit-projection.ts', 'src/cluster/history.ts', 'src/cluster/attachments.ts']
  const result = { version: 1, label, source, model_calls: 0, production_db_reads: 0, real_accounts: false,
    units: ['UTF-8 bytes', 'JavaScript UTF-16 length'], source_hashes: Object.fromEntries(sourceFiles.filter(file => existsSync(join(source, file))).map(file => [file, createHash('sha256').update(readFileSync(join(source, file))).digest('hex')])),
    sample_sha256: createHash('sha256').update(JSON.stringify({ base, schema, shared_content: shared.content })).digest('hex'),
    audit_script_sha256: createHash('sha256').update(readFileSync('scripts/audit-native-context-envelope.mjs')).digest('hex'),
    protocol_fixture_sha256: createHash('sha256').update(readFileSync('tests/fixtures/native-context-audit-server.mjs')).digest('hex'),
    shared_skill: { id: shared.id, name: shared.name, parsed_content: metrics(shared.content), sha256: createHash('sha256').update(shared.content).digest('hex') },
    coverage: { actual_adapter: 'Codex App Server stdio fixture', api: 'persistentReasoner full-input contrast using same controlled transport; provider HTTP protocol covered separately by specs',
      accounts: 'not executed', baseline_errors_retained: true }, rows }
  writeFileSync(output, JSON.stringify(result, null, 2)); process.stdout.write(JSON.stringify({ output, calls: rows.length, errors: rows.filter(row => row.scenario_error).length }) + '\n')
} finally { store.close() }
