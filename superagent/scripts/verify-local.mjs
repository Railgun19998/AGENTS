/** Read an existing isolated model acceptance run and exercise only local management gates. */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
const port = Number(process.argv[2] ?? 4180)
const base = `http://127.0.0.1:${port}/orchestrator/api/`
const evidence = []
async function request(method, path, body, key, extra = {}) {
  const response = await fetch(`${base}${path}`, { method, headers: { 'X-Orchestrator-Request': '1', 'Content-Type': 'application/json',
    ...(key ? { 'Idempotency-Key': key } : {}), ...extra }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const text = await response.text()
  const value = text ? JSON.parse(text) : null
  return { status: response.status, body: value }
}
const profiles = await request('GET', 'runtime-profiles')
assert.equal(profiles.body.length, 5); assert(!profiles.body.some(profile => profile.id === 'desktop'))
evidence.push({ check: 'runtime-list', status: 'passed', providers: profiles.body.map(profile => profile.id) })
const tasks = (await request('GET', 'task-groups')).body.items
const planned = tasks.find(task => task.planning?.kind === 'plan' && task.plan_id)
const checked = tasks.find(task => task.planning?.kind === 'self_check' && task.planning?.state === 'completed')
assert(planned && checked, 'Run one real goal and one self-check on the isolated host first')
let detail = (await request('GET', `task-groups/${planned.id}`)).body
const selfCheck = (await request('GET', `task-groups/${checked.id}`)).body
assert.equal(detail.plan.generated_by.role, 'orchestrator')
assert.equal(selfCheck.task.planning.checks.length, 6)
assert(selfCheck.task.planning.checks.every(check => check.status === 'reachable' && check.thread_id && check.turn_id))
assert.equal(new Set(selfCheck.task.planning.checks.map(check => check.thread_id)).size, 6)
evidence.push({ check: 'real-master-plan', status: 'passed', plan_source: detail.plan.generated_by })
evidence.push({ check: 'real-six-child-reachability', status: 'passed', results: selfCheck.task.planning.checks })
for (const [method, path, body, status, headers] of [
  ['POST', 'task-groups', { title: 'manual', goal: 'test' }, 400],
  ['PUT', `task-groups/${planned.id}/plan`, { expected_version: detail.task.version, steps: [] }, 404],
  ['POST', `task-groups/${planned.id}/pause`, { expected_version: detail.task.version }, 404],
  ['GET', 'artifacts/acceptance-probe/download', undefined, 404],
  ['POST', '../auth/login', {}, 404],
  ['GET', 'task-groups', undefined, 403, { Origin: 'https://untrusted.example' }],
]) {
  const response = await request(method, path, body, 'acceptance-boundary', headers)
  assert.equal(response.status, status, `${method} ${path}`)
  evidence.push({ check: `${method} ${path.replace(planned.id, ':id')}`, observed_status: status,
    status: status === 404 && path !== `task-groups/${planned.id}/plan` ? 'unimplemented' : 'passed' })
}
if (detail.task.stage === 'awaiting_plan_approval') {
  const approved = await request('POST', `task-groups/${planned.id}/approvals`, { expected_version: detail.task.version,
    target_hash: detail.plan.hash, stage: 'plan', decision: 'approve' }, 'acceptance-plan-approval')
  assert.equal(approved.status, 200); detail = approved.body
  const scope = { expected_version: detail.task.version, runtime: 'desktop', working_directory: 'C:\\Projects\\cluster-acceptance', tools: [], external_data: 'none', max_workers: 1 }
  assert.equal((await request('PUT', `task-groups/${planned.id}/execution`, scope, 'acceptance-desktop')).status, 400)
  const prepared = await request('PUT', `task-groups/${planned.id}/execution`, { ...scope, runtime: 'codex_app_server' }, 'acceptance-envelope')
  assert.equal(prepared.status, 200); detail = prepared.body
  const approval = { expected_version: detail.task.version, target_hash: detail.envelope.hash, stage: 'execution', decision: 'approve' }
  const executed = await request('POST', `task-groups/${planned.id}/approvals`, approval, 'acceptance-execution-approval')
  const replay = await request('POST', `task-groups/${planned.id}/approvals`, approval, 'acceptance-execution-approval')
  assert.deepEqual(executed, replay); detail = executed.body
  assert.equal(detail.task.stage, 'waiting_input'); assert(detail.work_items.every(item => item.attempts === 0))
  evidence.push({ check: 'live-stage-approvals-and-idempotency', status: 'passed', stage: detail.task.stage, work_items: detail.work_items.length, assignments: 0 })
  const delivery = await request('POST', `task-groups/${planned.id}/approvals`, { expected_version: detail.task.version,
    target_hash: detail.envelope.hash, stage: 'delivery', decision: 'approve' }, 'acceptance-delivery')
  assert.equal(delivery.status, 409)
  evidence.push({ check: 'delivery-not-ready', status: 'unimplemented', observed_status: delivery.status })
}
mkdirSync('.cache', { recursive: true })
writeFileSync('.cache/live-acceptance.json', `${JSON.stringify({ checked_at: new Date().toISOString(), port, evidence, plan: detail, self_check: selfCheck }, null, 2)}\n`)
console.log(JSON.stringify({ checks: evidence.length, child_reachability: '6/6', execution: detail.task.stage, output: '.cache/live-acceptance.json' }))
