/** Compiled M2 status/accepted-content checks with synthetic records in an isolated host only. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'

const candidate = resolve(process.argv[2] ?? '.cache/native-file-m2-build/app'), output = resolve(process.argv[3] ?? '.cache/native-file-m2-status')
mkdirSync(output, { recursive: true })
const directory = mkdtempSync(join(tmpdir(), 'agents-m2-status-')), data = join(directory, 'data'), project = join(directory, 'project')
mkdirSync(project)
const socket = createServer(); await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve))
const port = (socket.address() as { port: number }).port; await new Promise<void>(resolve => socket.close(() => resolve()))
const child = spawn(process.execPath, [join(candidate, 'local-host.js')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: data, CLUSTER_FILE_INPUT_DIR: join(directory, 'inputs') } })
const exited = new Promise<void>(resolve => child.once('close', () => resolve())); child.stdout.resume()
let diagnostic = ''; child.stderr.on('data', part => { diagnostic = (diagnostic + part).slice(-2000) })
const base = `http://127.0.0.1:${port}`, headers = { 'x-orchestrator-request': '1' }
try {
  let ready = false
  for (let n = 0; n < 100; n++) { try { if ((await fetch(base)).ok) { ready = true; break } } catch {} await new Promise(resolve => setTimeout(resolve, 100)) }
  assert.ok(ready, 'Candidate failed to start: ' + diagnostic)
  const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex'), path = join(project, 'result.txt'), original = 'registered content'
  writeFileSync(path, original)
  const sha256 = hash(original), root = 'project:' + hash(process.platform === 'win32' ? resolve(project).toLowerCase() : resolve(project)), now = new Date().toISOString()
  const artifact = { id: 'result', name: 'result.txt', path: 'result.txt', source_key: 'result.txt', revision: 1, sha256, bytes: Buffer.byteLength(original), media_type: 'text/plain',
    ticket_id: 'maker', assignment_id: 'make', agent_id: 'executor', plan_hash: 'plan-hash', created_at: now, file: { root_id: root, relative_path: 'result.txt', state: 'ready' } }
  const check = { id: 'check', artifact_id: 'result', sha256, status: 'passed', ticket_id: 'checker', assignment_id: 'review', agent_id: 'verifier', plan_hash: 'plan-hash', created_at: now, method: 'synthetic fixture', evidence: 'fixture only' }
  const db = new DatabaseSync(join(data, 'orchestrator.sqlite'))
  try {
    db.prepare('INSERT INTO cluster_task_group VALUES (?,?)').run('task', JSON.stringify({ id: 'task', title: 'Synthetic status fixture', goal: 'No model calls', owner: 'local-owner', version: 1, stage: 'completed', plan_id: 'plan', envelope_id: 'envelope', ticket_ids: ['checker'], created_at: now, updated_at: now, trigger_id: 'synthetic' }))
    db.prepare('INSERT INTO cluster_plan VALUES (?,?,?)').run('plan', 'task', JSON.stringify({ id: 'plan', task_group_id: 'task', revision: 1, hash: 'plan-hash', steps: [] }))
    db.prepare('INSERT INTO cluster_envelope VALUES (?,?)').run('envelope', JSON.stringify({ id: 'envelope', task_group_id: 'task', working_directory: project }))
    db.prepare('INSERT INTO ticket (id,value) VALUES (?,?)').run('checker', JSON.stringify({ id: 'checker', title: 'Fixture review', cluster: { taskGroupId: 'task', stepId: 'review', role: 'verifier' }, assignments: [{ id: 'review', state: 'ended' }], ended: { outcome: 'completed' } }))
    for (const [key, value] of [
      ['cluster-delivery:task', { artifacts: [artifact], checks: [check], manifest: { id: 'manifest', hash: 'manifest-hash', plan_hash: 'plan-hash', artifact_ids: ['result'], check_ids: ['check'], completed_at: now } }],
      ['cluster-delivery-file:result', { ...artifact, task_group_id: 'task', owner: 'local-owner', data: '' }],
    ]) db.prepare('INSERT INTO kv VALUES (?,?)').run(key as string, JSON.stringify(value))
  } finally { db.close() }
  const detail = async () => { const response = await fetch(base + '/orchestrator/api/task-groups/task', { headers }); assert.equal(response.status, 200); return response.json() as Promise<any> }
  const accepted = () => fetch(base + '/orchestrator/api/task-groups/task/results/result/download?revision=1&accepted=1', { headers })
  const first = await accepted(); assert.equal(first.status, 200); assert.equal(first.headers.get('x-agents-file-version'), 'verified'); assert.equal(await first.text(), original)
  let released = false
  for (let n = 0; n < 50; n++) { try { writeFileSync(path, 'changed content'); released = true; break } catch {} await new Promise(resolve => setTimeout(resolve, 20)) }
  assert.ok(released)
  const changed = await detail(); assert.equal(changed.task.stage, 'completed'); assert.equal(changed.delivery.artifacts[0].file.state, 'dirty'); assert.equal(changed.delivery.checks.length, 1)
  const mismatch = await accepted(); assert.equal(mismatch.status, 409); assert.equal((await mismatch.json() as any).code, 'hash_mismatch')
  writeFileSync(path, original); const restored = await detail(); assert.equal(restored.delivery.artifacts[0].file.state, 'dirty')
  const invalidated = await accepted(); assert.equal(invalidated.status, 409); assert.equal((await invalidated.json() as any).code, 'verification_required')
  const working = await fetch(base + '/orchestrator/api/task-groups/task/results/result/working', { headers }); assert.equal(working.status, 200); assert.equal(working.headers.get('x-agents-file-version'), 'working-unverified'); assert.equal(await working.text(), original)
  unlinkSync(path); const missing = await detail(); assert.equal(missing.delivery.artifacts[0].file.state, 'missing'); assert.equal(missing.task.stage, 'completed')
  const removed = await accepted(); assert.equal(removed.status, 404); assert.equal((await removed.json() as any).code, 'not_found')
  const served = Buffer.from(await fetch(base + '/local-ui.js').then(response => response.arrayBuffer())); assert.equal(hash(served), hash(readFileSync(join(candidate, 'local-ui.js'))))
  const report = { passed: true, at: new Date().toISOString(), candidate, frontend_sha256: hash(served), synthetic_records_only: true, model_calls: 0,
    checks: ['accepted-original', 'status-dirty', 'accepted-hash-mismatch', 'restored-bytes-do-not-revive-checks', 'explicit-working-version', 'status-missing', 'history-preserved', 'served-ui-hash'] }
  writeFileSync(join(output, 'result.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2))
} finally {
  child.kill(); await exited
  if (dirname(directory) !== tmpdir() || !basename(directory).startsWith('agents-m2-status-')) throw new Error('Unsafe cleanup')
  rmSync(directory, { recursive: true, force: true })
}
