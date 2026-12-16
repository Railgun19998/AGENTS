/** Uses a real dispatcher-produced synthetic input, copied temporary SQLite, and exact Codex stdio bytes. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
const [mode = 'final', label = mode] = process.argv.slice(2), evidence = resolve('.cache/candidates/agy-sandbox-codex-worker-2026-12-11')
const directory = join(evidence, 'fixtures', 'audit-' + label), baseline = join(evidence, 'baseline/files')
mkdirSync(directory, { recursive: true })
const load = (source, file) => import(pathToFileURL(join(source, file)).href)
const hash = text => createHash('sha256').update(text).digest('hex')
const sampleFile = join(evidence, 'fixtures/worker-sample.json'), database = join(evidence, 'fixtures/worker-sample.sqlite')
if (mode === 'seed') {
  assert.ok(!existsSync(sampleFile) && !existsSync(database), 'Sample already captured')
  const { deliveryHost } = await load(baseline, 'tests/fixtures/task-delivery.ts')
  const { NATIVE_CONTEXT_DELTA_PROTOCOL } = await load(baseline, 'src/cluster/native-context-delta.ts')
  const report = 'failed; 0 MPa; untested=null; precision=1.2300 MPa; synthetic original\n' + 'same original source🙂\n'.repeat(350)
  let ready
  const captured = new Promise(resolve => { ready = resolve })
  const host = deliveryHost({ async run(role, input, schema, signal, configuration, session) {
    if (role !== 'verifier') return { thread_id: 'synthetic-producer', turn_id: 'p', output: { state: 'ready', summary: report } }
    ready({ input, schema, configuration, session })
    await new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('synthetic seed closed')), { once: true }) })
  } })
  try {
    const detail = host.prepare(); host.effects.start()
    const capturedInput = await captured, group = host.store.cluster.groups.get(detail.task.id), plan = host.store.cluster.plans.get(group.plan_id)
    const ticket = group.ticket_ids.map(id => host.store.tickets.get(id)).find(ticket => ticket.cluster.role === 'verifier')
    const raw = JSON.parse(capturedInput.input), envelope = host.store.cluster.envelopes.get(group.envelope_id)
    for (const dependency of raw.dependencies) {
      const source = group.ticket_ids.map(id => host.store.tickets.get(id)).find(ticket => ticket.title === dependency.step)
      Object.assign(dependency, { step_id: source.cluster.stepId, ticket_id: source.id, assignment_id: source.assignments.at(-1).id })
    }
    raw.plan_projection = { id: plan.id, revision: plan.revision, hash: plan.hash, steps: plan.steps }
    raw.worker_authorization = { task_id: group.id, ticket_id: ticket.id, plan_hash: plan.hash, envelope_hash: envelope.hash, grant_id: group.grant_id, valid: true }
    // Extra irrelevant historical steps make first-round plan projection observable, without changing acceptance.
    const sharedPlan = raw.memory.recent.find(entry => entry.kind === 'plan')
    if (sharedPlan) {
      const original = host.store.memory.entries.get(sharedPlan.seq), value = JSON.parse(original.content)
      value.steps.push(...Array.from({ length: 20 }, (_, index) => ({ id: 'unrelated-' + index, title: 'synthetic historical detail '.repeat(20), acceptance: 'irrelevant historical acceptance '.repeat(30), role: 'analyst', depends_on: [] })))
      original.content = JSON.stringify(value)
      // Only this synthetic fixture is changed; raw source preservation is measured from this frozen sample onward.
      host.store.db.prepare('UPDATE cluster_memory_entry SET value=? WHERE seq=?').run(JSON.stringify(original), original.seq)
      Object.assign(sharedPlan, original)
    }
    const configuration = JSON.parse(JSON.stringify(capturedInput.configuration))
    configuration.context_protocol = configuration.context_protocol?.replace(NATIVE_CONTEXT_DELTA_PROTOCOL, '').trim()
    const session = JSON.parse(JSON.stringify(capturedInput.session)); delete session.resumed_thread
    host.store.db.prepare('VACUUM INTO ?').run(database)
    const sample = { raw, configuration, session, schema: capturedInput.schema, group_id: group.id, ticket_id: ticket.id,
      assignment_id: ticket.assignments.at(-1).id, report_sha256: hash(report), workspace: host.directory }
    writeFileSync(sampleFile, JSON.stringify(sample, null, 2))
  } finally { await host.close() }
  console.log(JSON.stringify({ mode, sample_sha256: hash(readFileSync(sampleFile)), model_calls: 0 })); process.exit(0)
}
assert.ok(['baseline', 'final'].includes(mode))
const source = mode === 'baseline' ? baseline : resolve('.'), output = join(evidence, 'payload-' + label + '.json')
assert.ok(!existsSync(output), 'Audit already exists; preserve evidence')
const sample = JSON.parse(readFileSync(sampleFile, 'utf8')), samplePath = join(directory, 'synthetic.sqlite')
copyFileSync(database, samplePath); mkdirSync(sample.workspace, { recursive: true })
const [{ Store }, { persistentReasoner }, { CodexReasoner }, { ClusterCommands }, { TaskDelivery }] = await Promise.all([
  load(source, 'src/app/store.ts'), load(source, 'src/cluster/runtime-session.ts'), load(source, 'src/executor/adapters/codex-reasoner.ts'),
  load(source, 'src/cluster/engine.ts'), load(source, 'src/cluster/delivery.ts')])
const workerContext = mode === 'final' ? (await load(source, 'src/cluster/worker-context.ts')).workerContextReasoner : undefined
const store = new Store(samplePath), commands = new ClusterCommands(store, () => '', () => {}, { validate() {} })
const delivery = new TaskDelivery(store, () => '2026-12-11T00:00:00+08:00'), rows = []
let scene, options = {}, reads = 0, index = 0
const state = join(directory, 'protocol-state.json')
const protocol = { async run(role, input, schema, signal, configuration, session, observe) {
  const file = join(directory, 'wire-' + ++index + '.jsonl'), parsed = JSON.parse(input), candidate = parsed.delivery_candidates?.[0]
  let answer = { state: 'ready', summary: 'synthetic audit result' }
  if (options.fail) answer = { audit_fail: true }
  if (options.read && candidate?.report_original) {
    const last = parsed.worker_original_results?.at(-1)?.result
    if (last) reads = last.offset + last.text.length
    if (reads < candidate.report_original.utf16_length) answer = { action: 'read_worker_original', ref: candidate.report_original.ref, sha256: candidate.report_original.sha256, offset: reads, length: 6000 }
  }
  const row = { scene, call: index, input, schema, wire_file: file, state: 'pending' }; rows.push(row)
  try {
    const adapter = new CodexReasoner({ binary: process.execPath, prefix: [resolve('tests/fixtures/native-context-audit-server.mjs'), file, state, Buffer.from(JSON.stringify(answer)).toString('base64')], timeout_ms: 5000 })
    const result = await adapter.run(role, input, schema, signal, configuration, session, observe); row.state = 'completed'; return result
  } catch (error) { row.state = 'failed'; row.error = error.message; throw error }
} }
const raw = structuredClone(sample.raw), scope = `${sample.group_id}:worker:${sample.configuration.agent.id}:verify`
raw.worker_authorization.assignment_id = sample.assignment_id
const session = { ...sample.session, event() {}, request: async () => ({ decision: 'decline' }) }
async function run(name, opts = {}, config = sample.configuration, native = session) {
  scene = name; options = opts; reads = 0
  let adapter = persistentReasoner(store, scope, protocol)
  if (workerContext) adapter = workerContext(store, sample.ticket_id, sample.assignment_id, () => commands.assertExecution(store.tickets.get(sample.ticket_id)), adapter)
  try { await adapter.run('verifier', JSON.stringify(raw), sample.schema, new AbortController().signal, config, native); assert.ok(!opts.fail, 'Expected failure') }
  catch (error) { if (!opts.fail) throw error }
}
const category = key => key === 'work_item' ? 'work_item' : ['memory', 'plan_projection'].includes(key) ? 'memory_plan'
  : key === 'dependencies' ? 'dependencies' : key === 'delivery_candidates' ? 'delivery_candidates'
  : key === 'worker_original_results' ? 'original_read_results' : /instruction|protocol/.test(key) ? 'input_instructions' : 'current_authority_metadata'
try {
  await run('first'); await run('same-thread')
  const dependency = raw.dependencies[0], sourceTicket = store.tickets.get(dependency.ticket_id)
  sourceTicket.assignments.at(-1).report.summary += '\nchanged=0 MPa; untested=null; still failed'
  store.tickets.save(sourceTicket); dependency.report = sourceTicket.assignments.at(-1).report
  await run('dependency-change')
  raw.dependencies = []; await run('dependency-withdraw')
  const candidateBefore = raw.delivery_candidates[0], producer = store.tickets.get(candidateBefore.ticket_id)
  const next = { ...producer.assignments.at(-1), id: 'synthetic-replacement-assignment', report: { ...producer.assignments.at(-1).report, summary: 'replacement frozen original; 0/null\n' + 'synthetic replacement🙂\n'.repeat(350) } }
  producer.assignments.push(next); store.tickets.save(producer)
  delivery.capture(producer, next.id, { summary: next.report.summary }, true)
  raw.delivery_candidates = delivery.candidates(sample.group_id).map(item => ({ ...item, report_text: Buffer.from(delivery.file(sample.group_id, item.id, 'local-owner').data, 'base64').toString('utf8') }))
  await run('candidate-replace')
  raw.work_item = { ...raw.work_item, acceptance: raw.work_item.acceptance + '; synthetic pending change requires verification' }
  await run('failed-change', { fail: true }); await run('failed-retry')
  await run('rotated-thread', {}, { ...sample.configuration, agent: { ...sample.configuration.agent, model: 'synthetic-other' } })
  const group = store.cluster.groups.get(sample.group_id), envelope = store.cluster.envelopes.get(group.envelope_id), grant = store.cluster.grants.get(group.grant_id)
  const changedEnvelope = { ...envelope, id: 'synthetic-auto-envelope', hash: 'sha256:' + 'a'.repeat(64), permission_mode: 'auto' }
  store.cluster.envelopes.add(changedEnvelope); store.cluster.grants.add({ ...grant, id: 'synthetic-auto-grant', envelope_hash: changedEnvelope.hash, scope: { ...grant.scope, permission_mode: 'auto' } })
  store.cluster.groups.save({ ...group, envelope_id: changedEnvelope.id, grant_id: 'synthetic-auto-grant' })
  raw.worker_authorization = { ...raw.worker_authorization, grant_id: 'synthetic-auto-grant', envelope_hash: changedEnvelope.hash }; raw.approved_scope.permission_mode = 'auto'
  await run('permission-change', {}, sample.configuration, { ...session, permission_mode: 'auto' })
  await run('on-demand-original', { read: true }, sample.configuration, { ...session, permission_mode: 'auto' })
  for (const runtime of ['provider_api', 'local_api']) {
    await run(runtime + '-control', {}, { ...sample.configuration, agent: { ...sample.configuration.agent, runtime } })
    assert.equal(rows.at(-1).input, JSON.stringify(raw), 'API input must remain complete')
  }
  const metrics = text => ({ utf8_bytes: Buffer.byteLength(text), utf16_length: text.length })
  for (const row of rows) {
    const wire = readFileSync(row.wire_file, 'utf8'), parts = [], escaped = text => JSON.stringify(text).slice(1, -1)
    function encode(value, path = [], kind = 'transport_metadata') {
      const key = path.at(-1)
      if (['developerInstructions', 'baseInstructions'].includes(key)) kind = 'static_instructions'
      if (key === 'outputSchema') kind = 'schema'
      if (key === 'config') kind = 'tool_configuration'
      if (path.join('/') === 'params/input/0/text' && typeof value === 'string' && value.startsWith(row.input)) {
        const parsed = JSON.parse(row.input); parts.push({ category: 'transport_metadata', text: '"' + escaped('{') })
        Object.entries(parsed).forEach(([key, value], i) => parts.push({ category: category(key), text: escaped((i ? ',' : '') + JSON.stringify(key) + ':' + JSON.stringify(value)) }))
        parts.push({ category: 'transport_metadata', text: escaped('}') + escaped(value.slice(row.input.length)) + '"' }); return
      }
      if (Array.isArray(value)) { parts.push({ category: kind, text: '[' }); value.forEach((item, i) => { if (i) parts.push({ category: kind, text: ',' }); encode(item, [...path, String(i)], kind) }); parts.push({ category: kind, text: ']' }); return }
      if (value && typeof value === 'object') { parts.push({ category: kind, text: '{' }); Object.entries(value).forEach(([key, value], i) => { parts.push({ category: kind, text: (i ? ',' : '') + JSON.stringify(key) + ':' }); encode(value, [...path, key], kind) }); parts.push({ category: kind, text: '}' }); return }
      parts.push({ category: kind, text: JSON.stringify(value) })
    }
    for (const line of wire.trimEnd().split('\n')) { encode(JSON.parse(line)); parts.push({ category: 'transport_metadata', text: '\n' }) }
    assert.equal(parts.map(part => part.text).join(''), wire)
    row.wire = metrics(wire); row.wire_sha256 = hash(wire); row.categories = {}
    for (const part of parts) { const size = metrics(part.text), sum = row.categories[part.category] ??= { utf8_bytes: 0, utf16_length: 0 }; sum.utf8_bytes += size.utf8_bytes; sum.utf16_length += size.utf16_length }
    assert.equal(Object.values(row.categories).reduce((sum, part) => sum + part.utf8_bytes, 0), row.wire.utf8_bytes)
  }
  const source_hashes = Object.fromEntries(['src/cluster/worker-context.ts', 'src/cluster/native-context-delta.ts', 'src/cluster/runtime-session.ts', 'src/executor/dispatcher.ts', 'src/executor/adapters/codex-reasoner.ts'].filter(file => existsSync(join(source, file))).map(file => [file, hash(readFileSync(join(source, file)))]))
  writeFileSync(output, JSON.stringify({ mode, label, source, source_hashes, script_sha256: hash(readFileSync(resolve('scripts/audit-agy-worker.mjs'))),
    sample_sha256: hash(readFileSync(sampleFile)), original_database_sha256: hash(readFileSync(database)), model_calls: 0,
    production_database: false, tool_configuration: 'Same native session and config/read fixture; new bounded host read action is included in schema cost',
    unobservable: ['runtime-injected native tool declarations', 'server-side history/compaction', 'real tokens/cost/cache'], rows }, null, 2))
  console.log(JSON.stringify({ mode, calls: rows.length, sample_sha256: hash(readFileSync(sampleFile)), output }))
} finally { store.close() }
