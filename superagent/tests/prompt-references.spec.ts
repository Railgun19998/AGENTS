import { expect, it } from 'vitest'
import { chatWindow, ReadChatHistory } from '../src/cluster/chat-window.ts'
import { prepareContextDelta } from '../src/cluster/native-context-delta.ts'
import { projectRepeatedContext } from '../src/cluster/prompt-references.ts'

it('replaces only complete matching memory chunks and retains provenance, state and blocks', () => {
  const item = { id: 'item', report: '0 MPa, null'.repeat(1500), blocks: [{ kind: 'text', text: 'exact' }] }
  const report = JSON.stringify({ state: 'ready', summary: item.report, blocks: item.blocks })
  const row = { kind: 'worker.report', ticket_id: item.id, assignment_id: 'attempt' }
  const packet = { goal: '用户目标', message: '新要求', work_items: [item], memory_context: { goal: '用户目标', recent: [
    { ...row, seq: 1, key: 'r:0', content: report.slice(0, 12000) },
    { ...row, seq: 2, key: 'r:12000', content: report.slice(12000) },
    { ...row, seq: 3, key: 'other:12000', content: report.slice(12000) },
    { ...row, seq: 4, key: 'different:0', content: report.replace('exact', 'other') },
    { seq: 5, key: 'conversation-user:current:0', kind: 'conversation.user', content: '新要求' },
    { seq: 6, key: 'conversation-user:prior:0', kind: 'conversation.user', content: '新要求' },
    { seq: 7, key: 'first:0', kind: 'user.goal', content: '用户目标' },
  ] } }
  const value = structuredClone(packet)
  expect(projectRepeatedContext(value, 'current')).toBe(true)
  expect(value.memory_context).not.toHaveProperty('goal')
  expect(value.memory_context).toMatchObject({ goal_from: 'goal', recent: [
    { ...row, seq: 1, content: '', report_from: { state: 'ready', work_item_id: 'item' } },
    { ...row, seq: 2, content: '', part_of_seq: 1 }, packet.memory_context.recent[2], packet.memory_context.recent[3],
    { content_from: 'message' }, packet.memory_context.recent[5], { content_from: 'goal' },
  ] })
  expect(value.work_items).toEqual([item])
})

it('keeps authorization and sends the full handoff on a different assignment, different input or change', () => {
  const make = (assignment_id = 'a', revision = 1) => ({
    goal: 'task', constraints: ['limit'], worker_authorization: { valid: true, assignment_id },
    work_item: { id: 's', acceptance: 'exact' }, plan_projection: { steps: [{ id: 's', acceptance: 'exact' }] },
    file_handoff: [{ path: 'input', revision }], file_writes: ['output'],
  })
  const original = make()
  projectRepeatedContext(original)
  expect(original.plan_projection.steps).toEqual([{ id: 's', step_from: 'work_item' }])
  const previous = prepareContextDelta(original, undefined, 'x')
  const next = make()
  projectRepeatedContext(next)
  prepareContextDelta(next, previous, 'x')
  expect(next).toMatchObject({ worker_authorization: make().worker_authorization, file_writes: ['output'] })
  for (const field of ['goal', 'constraints', 'plan_projection', 'file_handoff']) expect(next).not.toHaveProperty(field)
  for (const [value, input] of [[make('b'), 'x'], [make(), 'y'], [make('a', 2), 'x']] as const) {
    prepareContextDelta(value, previous, input)
    expect(value.file_handoff).toHaveLength(1)
  }
})

it('never reuses a report across attempts, clears removals, and isolates consultation state per input', () => {
  const a = { id: 'a', attempts: 1, report: 'ready' }, b = { ...a, id: 'b' }
  const first = { work_items: [a, b, { ...a, id: 'c' }], consultation_results: ['first'], master_parallel_notes: 'plan' }
  const previous = prepareContextDelta(structuredClone(first), undefined, 'x')
  const next = { ...first, work_items: [b, { ...a, attempts: 2 }], consultation_results: ['first', 'second'] }
  prepareContextDelta(next, previous, 'x')
  expect(next).toMatchObject({ work_items: [{ ...a, attempts: 2 }], consultation_results: ['second'],
    native_context_delta: { work_items: { removed: ['c'], order: ['b', 'a'] } } })
  expect(next).not.toHaveProperty('master_parallel_notes')
  const changed = structuredClone(first)
  prepareContextDelta(changed, previous, 'y')
  expect(changed).toMatchObject({ consultation_results: ['first'], master_parallel_notes: 'plan', native_context_delta: { reset_results: true } })
})

it('pages the visible JSON exactly, preserves surrogate pairs, and refuses caller-selected chats', () => {
  const original = { role: 'user', text: 'x' + '🧭'.repeat(7000), blocks: [{ text: '0/null' }] }
  const window = chatWindow([original, { role: 'assistant', text: 'recent' }])!
  const read = { action: 'read_chat_history' as const, index: 0, offset: 0 }
  expect(ReadChatHistory.safeParse({ ...read, task_id: 'other' }).success).toBe(false)
  expect(window.read({ ...read, index: 1 })).toEqual({ error: 'invalid_index' })
  expect(window.read({ ...read, query: 'missing' })).toEqual({ error: 'no_match' })
  let result = ''
  while (true) {
    const page = window.read({ ...read, offset: result.length })
    expect(page.content).toBeTruthy()
    expect(page.content).not.toMatch(/[\uD800-\uDBFF]$/)
    result += page.content
    if (page.next_offset === null) break
    expect(page.next_offset).toBe(result.length)
  }
  expect(JSON.parse(result)).toEqual(original)
  expect(window.recent).toEqual([{ role: 'assistant', text: 'recent' }])
})
