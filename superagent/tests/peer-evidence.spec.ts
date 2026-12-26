import { expect, it } from 'vitest'
import type { Assignment } from '../src/core/model.ts'
import type { ClusterEvent } from '../src/cluster/model.ts'
import { peerEvidence } from '../src/cluster/peer-evidence.ts'

const at = '2026-12-01T00:00:00.000Z'
const processInstance = 'a978cca2-2a93-46ab-bb45-655f3fb400ce'
const attempt: Assignment = { id: 'build-1', state: 'ended', createdAt: at, native: {
  runtime: 'codex_app_server', configuration_hash: 'cfg', state: 'completed', thread_id: 'thread', turn_id: 'original',
  execution: { plan_id: 'first', envelope_id: 'scope', grant_id: 'grant', visibility: 'team' },
} }
const row = (seq: number, type: string, data: ClusterEvent['data']): ClusterEvent =>
  ({ task_group_id: 'task', version: 5, seq, type, at, data })
function exchange(question_id = 'q1', turn_id = 'answer-1', seq = 10) {
  const route = { plan_id: 'third', question_id }
  const question = row(seq, 'collaboration.peer_question', { ...route, agent_id: 'verifier', step_id: 'test',
    ticket_id: 't2', assignment_id: 'check-3', recipient_ticket_id: 't1', recipient_assignment_id: 'build-1',
    recipient_step_id: 'build', recipient_agent_id: 'executor' })
  const audit = row(seq + 1, 'native.peer_audit', { ticket_id: 't1', assignment_id: 'build-1', question_id,
    thread_id: 'thread', turn_id, complete: true, unresolved: false, partial: false, audit: { unknown: 1 } })
  const reply = row(seq + 2, 'collaboration.peer_reply', { ...route, agent_id: 'executor', step_id: 'build',
    ticket_id: 't1', assignment_id: 'build-1', recipient_ticket_id: 't2', recipient_assignment_id: 'check-3',
    recipient_step_id: 'test', recipient_agent_id: 'verifier', thread_id: 'thread', turn_id: 'original', mode: 'original' })
  return { question, audit, reply, events: [question, audit, reply] }
}

it('reconstructs each historical reply under the revised plan without guessing process or startup mode', () => {
  const first = exchange(), next = exchange('q2', 'answer-2', 20)
  const proof = peerEvidence([...next.events, ...first.events])
  expect(proof(first.reply, attempt)).toEqual({ resumption: 'confirmed', session_action: 'unknown', audit_seq: 11,
    thread_id: 'thread', original_turn_id: 'original', turn_id: 'answer-1' })
  expect(proof(next.reply, attempt)).toMatchObject({ resumption: 'confirmed', audit_seq: 21, turn_id: 'answer-2' })
})

it.each(['continued', 'restored'])('only projects the correlated %s receipt and process identity', session_action => {
  const { events, reply, audit } = exchange()
  Object.assign(audit.data, { session_action, resumption: 'confirmed', process_instance: processInstance,
    plan_id: 'third', original_turn_id: 'original', step_id: 'build', agent_id: 'executor', prompts: ['private'], reasoning: 'private' })
  expect(peerEvidence(events)(reply, attempt)).toEqual({ resumption: 'confirmed', session_action, audit_seq: 11,
    thread_id: 'thread', original_turn_id: 'original', turn_id: 'answer-1', process_instance: processInstance })
  audit.data.process_instance = 'untrusted data'
  expect(peerEvidence(events)(reply, attempt)).not.toHaveProperty('process_instance')
  expect(peerEvidence(events)(reply, attempt).session_action).toBe('unknown')
  delete audit.data.process_instance
  expect(peerEvidence(events)(reply, attempt).session_action).toBe('unknown')
})

it('does not confuse a partial file observation with a failed native continuation', () => {
  const { events, reply, audit } = exchange()
  audit.data.partial = true
  expect(peerEvidence(events)(reply, attempt).resumption).toBe('confirmed')
})

it('attributes an explicit mismatch to the unavailable target even when no turn started', () => {
  const { question, audit } = exchange()
  const notice = row(12, 'collaboration.peer_unavailable', { ...question.data, thread_id: 'asker', turn_id: 'asking' })
  delete audit.data.turn_id
  Object.assign(audit.data, { plan_id: 'third', original_turn_id: 'original', resumption: 'failed', unresolved: true })
  const proof = peerEvidence([notice, question, audit])
  expect(proof(notice, attempt)).toEqual({ resumption: 'failed', session_action: 'unknown', audit_seq: 11 })
  expect(proof(notice, { ...attempt, id: 'check-3' }).resumption).toBe('unknown')
  notice.data.recipient_agent_id = 'other'
  expect(peerEvidence([question, audit, notice])(notice, attempt).resumption).toBe('unknown')
})

it('does not convert a timed out or otherwise unavailable reply into confirmed continuity or failure', () => {
  const { question, audit } = exchange()
  const notice = row(12, 'collaboration.peer_unavailable', { ...question.data })
  for (const resumption of ['confirmed', 'unknown', undefined]) {
    audit.data.resumption = resumption
    expect(peerEvidence([question, audit, notice])(notice, attempt).resumption).toBe('unknown')
  }
})

it('distinguishes an attested thread mismatch from missing proof, without returning the other thread', () => {
  const { events, reply, audit } = exchange()
  audit.data.thread_id = 'wrong'
  expect(peerEvidence(events)(reply, attempt)).toEqual({ resumption: 'failed', session_action: 'unknown', audit_seq: 11 })
  expect(peerEvidence([events[0]!, reply])(reply, attempt).resumption).toBe('unknown')
})

it.each(['provider_api', 'local_api', 'local_api_private'] as const)('excludes API history (%s) and active steering', runtime => {
  const { events, reply, question } = exchange()
  const proof = peerEvidence(events)
  expect(proof(question, attempt)).toEqual({})
  expect(proof(reply, { ...attempt, native: { ...attempt.native!, runtime } })).toEqual({})
  reply.data.mode = 'active'
  expect(peerEvidence(events)(reply, attempt)).toEqual({})
})

it.each([
  ['question', 'plan_id', 'first'], ['question', 'recipient_ticket_id', 't3'], ['question', 'assignment_id', 'other'],
  ['reply', 'recipient_step_id', 'wrong'], ['reply', 'agent_id', 'another'], ['reply', 'turn_id', 'answer-1'],
  ['audit', 'plan_id', 'first'], ['audit', 'ticket_id', 'other'], ['audit', 'assignment_id', 'other'],
  ['audit', 'question_id', 'q2'], ['audit', 'complete', false], ['audit', 'unresolved', true],
  ['audit', 'turn_id', ' '], ['audit', 'turn_id', 'original'], ['audit', 'resumption', 'unknown'],
  ['audit', 'original_turn_id', 'forged'],
] as const)('rejects a conflicting %s field %s=%s', (source, key, value) => {
  const sample = exchange()
  sample[source].data[key] = value
  expect(peerEvidence(sample.events)(sample.reply, attempt)).toEqual({ resumption: 'unknown', session_action: 'unknown' })
})

it('requires one ordered question, complete audit and successful reply from the same task and assignment', () => {
  const { events, question, audit, reply } = exchange()
  for (const extra of [...events, { ...reply, type: 'collaboration.peer_unavailable' }])
    expect(peerEvidence([...events, extra])(reply, attempt).resumption).toBe('unknown')
  for (const invalid of [{ ...audit, seq: 9 }, { ...audit, seq: 13 }, { ...audit, task_group_id: 'other' }])
    expect(peerEvidence([question, invalid, reply])(reply, attempt).resumption).toBe('unknown')
  expect(peerEvidence(events)(reply, { ...attempt, id: 'later' }).resumption).toBe('unknown')
  expect(peerEvidence([question, audit])(reply, attempt).resumption).toBe('unknown')
})

it('rejects replay of another answer or any formal turn even beyond the current query page', () => {
  const { events, reply } = exchange()
  const duplicate = exchange('q2', 'answer-1', 20)
  const proof = peerEvidence([...events, ...duplicate.events])
  expect(proof(reply, attempt).resumption).toBe('unknown')
  expect(proof(duplicate.reply, attempt).resumption).toBe('unknown')
  for (const source of [{ thread_id: 'thread' }, { assignment_id: 'build-1' }]) {
    const formal = row(1, 'native.session.turn', { ...source, turn_id: 'answer-1' })
    expect(peerEvidence([formal, ...events])(reply, attempt).resumption).toBe('unknown')
  }
})
