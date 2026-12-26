/** Cross-check live fixture receipts without starting a model or executing generated code.
 * node scripts/audit-lifecycle-live.mjs <provider-uuid> [--partial]
 * Partial mode verifies completed rounds only and never reports full acceptance. */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'

const [, , fixture, mode] = process.argv
assert.match(fixture, /^(codex|agy)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
const root = join('.cache/lifecycle-live', fixture)
const report = JSON.parse(readFileSync(join(root, 'report.json'), 'utf8'))
assert(report.live && report.synthetic && report.scripted_owner && dirname(report.directory) === resolve(root))
const db = new DatabaseSync(join(root, 'fixture.sqlite'), { readOnly: true })
const rows = sql => db.prepare(sql).all().map(row => JSON.parse(row.value))
const events = rows('SELECT value FROM cluster_event ORDER BY seq').filter(e => e.task_group_id === report.task)
const delivered = events.filter(e => e.type === 'delivery.completed')
const tickets = new Map(rows('SELECT value FROM ticket').map(t => [t.id, t]))
const plans = rows('SELECT value FROM cluster_plan')
db.close()
const rounds = report.rounds.filter(r => r.work && r.review)
assert(rounds.length > 0 && delivered.length === rounds.length)
if (mode !== '--partial') assert(report.finished && rounds.length === 4)
const files = { discount: 'discount.mjs', shipping: 'shipping.mjs', checkout: 'checkout.mjs', readme: 'README.md', coupon: 'coupon.mjs' }
const seen = new Map(), counts = []
for (const [index, row] of rounds.entries()) {
  const { work, review, decision } = row
  const previous = rounds[index - 1]
  assert(row.approved && row.revision === index + 1 && plans.some(p => p.hash === row.plan && p.revision === row.revision))
  assert(decision.thread_id && decision.turn_id && delivered[index].data.master_decision === decision.action)
  assert.deepEqual(delivered[index].data.basis, decision.basis)
  assert(review.raw_report && review.ticket_id === work.verify.ticket && review.assignment_id === work.verify.assignment && review.plan_hash === row.plan)
  const required = index ? ['sessions'] : ['attempts', 'peers']
  for (const kind of required) assert(events.some(e => e.type === 'execution.records_read' && e.data.kind === kind && e.data.ticket_id === work.verify.ticket))
  const changed = [Object.keys(work), ['shipping', 'readme', 'verify'], ['coupon', 'checkout', 'readme', 'verify'], ['shipping', 'readme', 'verify']][index]
  for (const [name, w] of Object.entries(work)) {
    const t = tickets.get(w.ticket), a = t.assignments.at(-1), before = previous?.work[name]
    assert(t.cluster.stepId === name && t.assignments.length === w.count && a.id === w.assignment)
    if (changed.includes(name)) assert(plans.some(p => p.id === a.native.execution.plan_id && p.hash === row.plan))
    assert(w.thread && w.turn && a.native.thread_id === w.thread && a.native.turn_id === w.turn && a.native.state === 'completed')
    assert(!seen.has(w.thread) || seen.get(w.thread) === name)
    if (!changed.includes(name)) {
      assert.deepEqual(w, before)
      assert.equal(row.versions[name], previous.versions[name])
    } else if (before && name !== 'verify') {
      assert(w.ticket !== before.ticket && w.thread === before.thread && w.turn !== before.turn && a.native.resumption === 'confirmed')
      assert.notEqual(row.versions[name], previous.versions[name])
    } else assert(!seen.has(w.thread) && a.native.session_action === 'new')
    seen.set(w.thread, name)
    if (name === 'coupon') {
      assert(a.input_reports.some(r => r.ticket_id === work.discount.ticket && r.assignment_id === work.discount.assignment))
      assert(review.inputs.some(i => i.ticket_id === work.discount.ticket && a.input_artifact_ids.includes(i.artifact_id)))
    }
    if (name === 'verify') continue
    const input = review.inputs.find(i => i.assignment_id === w.assignment && i.ticket_id === w.ticket && i.sha256 === row.versions[name])
    assert(input && row.checks.some(c => c.artifact_id === input.artifact_id && c.sha256 === input.sha256 && c.assignment_id === review.assignment_id))
    if (report.finished && row === rounds.at(-1))
      assert.equal(createHash('sha256').update(readFileSync(join(report.directory, files[name]))).digest('hex'), input.sha256)
  }
  const outstanding = [...row.checks, ...row.scenarios].filter(c => c.status !== 'passed' || c.review_reason)
    .map(c => [c.item_id ?? c.artifact_id, c.status])
  counts.push({ revision: row.revision, files: row.checks.length, scenarios: row.scenarios.length, decision: decision.action, outstanding })
}
const { work } = rounds[0]
assert(work.shipping.start < work.discount.finish && work.discount.start < work.shipping.finish)
for (const [from, to] of [['readme','shipping'], ['verify','discount']])
  assert(events.some(e => e.type === 'collaboration.peer_reply' && e.data.mode === 'original' &&
    e.data.ticket_id === work[to].ticket && e.data.recipient_ticket_id === work[from].ticket && e.data.thread_id === work[to].thread))
const starts = report.leases.filter(l => !l.warm)
if (report.finished) assert(starts.every(l => l.exit))
// New leases only learn their thread after startup. Cross-check them with
// the corresponding plan/decision or worker receipt, never just the step ID.
const lastByThread = new Map(), planning = new Set()
let known = 0
for (const lease of report.leases) {
  const row = rounds[lease.round - 1], name = lease.scope.split(':').at(-1)
  let thread = row?.work[name]?.thread
  if (name === 'master') {
    thread = planning.has(lease.round) ? row?.decision.thread_id :
      plans.find(p => p.revision === lease.round)?.generated_by?.thread_id
    planning.add(lease.round)
  }
  if (lease.thread && thread) assert.equal(lease.thread, thread)
  thread ??= lease.thread
  if (!thread && mode === '--partial') continue
  assert(thread && lease.pid)
  const old = lastByThread.get(thread)
  if (lease.warm) assert(old && old.pid === lease.pid && (!old.exit || lease.acquired < old.exit))
  else {
    if (old) assert(old.exit && old.exit <= lease.acquired, 'Overlapping native session owners')
    lastByThread.set(thread, lease)
  }
  known++
}
const shipping = report.leases.filter(l => l.scope.endsWith(':worker:executor:shipping'))
if (rounds.length === 4) {
  const cold = shipping.find(l => l.round === 4), old = starts.find(l => l.pid === report.release.pid)
  assert(old.exit >= report.release.requested && old.exit <= report.release.confirmed && report.release.confirmed <= cold.acquired)
  assert(cold.pid !== old.pid && !cold.warm && cold.thread === work.shipping.thread && rounds[3].work.shipping.action === 'restored')
}
const clean = counts.every(c => c.decision === 'deliver' && !c.outstanding.length)
const full = mode !== '--partial' && clean && report.passed
console.log(JSON.stringify({ fixture, full, counts, known, leases: report.leases.length, launches: starts.length,
  exits: starts.filter(l => l.exit).length, shipping: shipping.map(l => [l.round, l.pid, l.warm]), release: report.release }))
if (!clean || (mode !== '--partial' && !full)) process.exitCode = 1
