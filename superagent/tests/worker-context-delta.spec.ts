import { expect, it } from 'vitest'
import { prepareContextDelta } from '../src/cluster/native-context-delta.ts'

it('retains the review identity on continuation and withdraws the report when rework ends', () => {
  const history = () => ({ verification_history: [{ ticket_id: 'check', assignment_id: 'a',
    verification_report: { round: 1, status: 'failed' }, report: { summary: '需要返工' } }] })
  const prior = prepareContextDelta(history(), undefined, 'one'), next = history()
  const resumed = prepareContextDelta(next, prior, 'two')
  expect(next.verification_history[0]).toEqual({ ticket_id: 'check', assignment_id: 'a',
    verification_report: { round: 1, status: 'failed' }, report_continued: true })
  const removed: any = {}
  prepareContextDelta(removed, resumed, 'three')
  expect(removed.native_context_delta.cleared_fields).toContain('/verification_history')
  expect(removed.native_context_delta.worker_bodies.removed).toContain('verification_history/check@a')
})

const base = () => ({ work_item: { id: 'work-one', acceptance: '完整验收' }, dependencies: [{ ticket_id: 'dep', assignment_id: 'a', report: { summary: '0 MPa; null' } }],
  delivery_candidates: [{ id: 'candidate', revision: 1, sha256: 'one', report_text: 'frozen' }], approved_scope: { permission_mode: 'ask' },
  file_writes: ['output.txt'], file_handoff: [{ path: 'input.txt', revision: 1 }], worker_authorization: { plan_hash: 'p', grant_id: 'g', valid: true } })
it('suppresses confirmed worker bodies but sends current authority and version metadata every turn', () => {
  const first = base(), prior = prepareContextDelta(first, undefined, 'one'), next: any = base()
  prepareContextDelta(next, prior, 'two')
  expect(next.work_item).toBeUndefined()
  expect(next.dependencies[0]).toMatchObject({ ticket_id: 'dep', assignment_id: 'a' })
  expect(next.dependencies[0].report).toBeUndefined()
  expect(next.delivery_candidates[0]).toMatchObject({ id: 'candidate', sha256: 'one', revision: 1 })
  expect(next.delivery_candidates[0].report_text).toBeUndefined()
  for (const field of ['approved_scope', 'file_writes', 'file_handoff', 'worker_authorization']) expect(next[field]).toEqual(base()[field as keyof ReturnType<typeof base>])
})
it('signals worker body replacement, removal and empty collections without confusing different identities', () => {
  const prior = prepareContextDelta(base(), undefined, 'one'), next: any = base()
  next.dependencies = [{ ticket_id: 'new-dep', assignment_id: 'b', report: { summary: '0 MPa; null' } }]
  next.delivery_candidates = []; delete next.work_item
  prepareContextDelta(next, prior, 'one')
  expect(next.dependencies[0].report).toEqual({ summary: '0 MPa; null' })
  expect(next.delivery_candidates).toEqual([])
  expect(next.native_context_delta.cleared_fields).toContain('/work_item')
  expect(next.native_context_delta.worker_bodies.removed).toEqual(expect.arrayContaining(['delivery_candidates/candidate@1:one', 'dependencies/dep@a']))
  const removed: any = {}; prepareContextDelta(removed, prior, 'one')
  expect(removed.native_context_delta.cleared_fields).toEqual(expect.arrayContaining(['/dependencies', '/delivery_candidates']))
})
