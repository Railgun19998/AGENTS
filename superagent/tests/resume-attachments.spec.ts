/** Exercise the inbox, real file archive, dispatcher and native session store together. */
import { createCanvas } from '@napi-rs/canvas'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { identity, steeringHost } from './fixtures/steering.ts'

it.each(['checkpoint', 'legacy'])('continues an interrupted verifier when a screenshot was already archived (%s)', async mode => {
  const inputs = mkdtempSync(join(tmpdir(), 'interrupted-inputs-'))
  vi.stubEnv('CLUSTER_FILE_INPUT_DIR', inputs)
  const worker = vi.fn<Reasoner['run']>(async (role, _input, _schema, _signal, _config, session) => {
    const thread_id = 'saved-' + role
    session!.event('session.started', { thread_id })
    session!.submission?.('accepted')
    if (role === 'verifier' && !session!.resumed_thread) {
      session!.event('native.tool', { toolCallId: 'read-report', sessionUpdate: 'tool_call', name: 'view_file' })
      session!.event('native.tool', { toolCallId: 'read-report', sessionUpdate: 'tool_call_update', status: 'completed' })
      throw new Error('AGY 本轮返回空响应')
    }
    return { thread_id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '已核对' } }
  })
  const master = vi.fn<Reasoner['run']>(async (_role, input) => ({
    thread_id: 'master', turn_id: crypto.randomUUID(), output: JSON.parse(input).purpose === 'task_message'
      ? { reply: '继续验收', forward: null, control: 'resume' } : { reply: '已记录', questions: [] },
  }))
  const h = steeringHost('unused', { run: worker }, { run: master })
  try {
    const png = createCanvas(3, 3).toBuffer('image/png')
    const file = await h.store.cluster.attachments.receive('screen.png', (async function* () { yield png })(), 'local-owner', crypto.randomUUID())
    const note = await h.store.cluster.attachments.receive('note.txt', (async function* () { yield Buffer.from('说明') })(), 'local-owner', crypto.randomUUID())
    const { task } = h.start(['executor', 'verifier'])
    h.store.cluster.attachments.bind([file.id, note.id], task.id, 'local-owner')
    await h.effects.idle()
    expect(worker).toHaveBeenCalledTimes(2)
    expect(worker.mock.calls[1]![4]?.attachment_context?.archived).toBe(true)
    const keys = h.store.keys('cluster-runtime-session:' + task.id + ':worker:verifier:s1:')
    expect(keys).toHaveLength(1)
    const key = keys[0]!
    const assignment_id = h.store.tickets.get(task.ticket_ids[1]!)!.assignments[0]!.id
    const original = { thread_id: 'saved-verifier', assignment_id }
    expect(h.store.get(key)).toMatchObject({ ...original, completed: false, attachment_policy: 1, delivered_attachments: [] })
    if (mode === 'legacy') h.store.set(key, original)
    expect(h.engine.taskResumeEligibility(task.id, 'local-owner')).toEqual({ ok: true })
    if (mode === 'legacy') expect(h.store.get(key)).toEqual(original)
    h.orchestrator.message(task.id, { text: '按原计划恢复验收' }, identity())
    await h.effects.idle()
    expect(worker.mock.calls.map(call => call[0])).toEqual(['executor', 'verifier', 'verifier'])
    const last = worker.mock.calls.at(-1)!
    expect(last[5]?.resumed_thread).toBe(original.thread_id)
    expect(last[5]?.read_paths ?? []).toEqual([])
    expect(last[4]?.attachments ?? []).toEqual([])
    expect(h.store.get(key)).toMatchObject({ thread_id: original.thread_id, completed: true, attachment_policy: 1 })
    const detail = h.engine.taskGroup(task.id, 'local-owner')
    expect(detail.work_items[1]).toMatchObject({ attempts: 2, resumption: 'confirmed' })
    expect(h.store.tickets.get(task.ticket_ids[1]!)!.assignments.at(-1)?.report?.state).toBe('ready')
    // The verifier's response does not replace the host's independent delivery checks.
    expect(detail.task).toMatchObject({ plan_id: task.plan_id, grant_id: task.grant_id, stage: 'verifying' })
  } finally {
    vi.unstubAllEnvs()
    await h.close()
    rmSync(inputs, { recursive: true, force: true })
  }
})

it('resumes the same independent verifier after the master alone receives a screenshot', async () => {
  const inputs = mkdtempSync(join(tmpdir(), 'resume-inputs-'))
  vi.stubEnv('CLUSTER_FILE_INPUT_DIR', inputs)
  const worker = vi.fn<Reasoner['run']>(async (role, _input, _schema, _signal, _config, session) => {
    const thread_id = 'saved-' + role
    session!.event('session.started', { thread_id })
    return { thread_id, turn_id: crypto.randomUUID(), output: role === 'verifier' && !session!.resumed_thread
      ? { state: 'blocked', summary: '验收暂时中断' } : { state: 'ready', summary: '已核对' } }
  })
  const master = vi.fn<Reasoner['run']>(async (_role, input) => {
    const body = JSON.parse(input)
    return { thread_id: 'master', turn_id: crypto.randomUUID(), output: body.purpose === 'task_message'
      ? { reply: '收到', forward: null, control: body.message === '按原计划恢复验收' ? 'resume' : null }
      : { reply: '已记录', questions: [] } }
  })
  const h = steeringHost('unused', { run: worker }, { run: master })
  try {
    const { task } = h.start(['executor', 'verifier'])
    await h.effects.idle()
    const detail = () => h.engine.taskGroup(task.id, 'local-owner')
    const blocked = detail()
    expect(blocked.task.stage).toBe('waiting_input')
    const image = createCanvas(3, 3).toBuffer('image/png')
    const file = await h.store.cluster.attachments.receive('screen.png', (async function* () { yield image })(), 'local-owner', crypto.randomUUID())
    h.orchestrator.message(task.id, { text: '？', attachment_ids: [file.id] }, identity())
    await h.effects.idle()
    const question = master.mock.calls.find(call => JSON.parse(call[1]).message === '？')
    expect(question?.[4]?.attachments?.map(a => a.id)).toEqual([file.id])
    expect(worker).toHaveBeenCalledTimes(2)
    expect(detail().task.version).toBe(blocked.task.version)
    const request = h.orchestrator.message(task.id, { text: '按原计划恢复验收' }, identity())
    await h.effects.idle()
    expect(detail().events.find(e => e.type === 'conversation.replied' && e.data.id === request.id)?.data.control).toMatchObject({ action: 'resume' })
    expect(worker.mock.calls.map(call => call[0])).toEqual(['executor', 'verifier', 'verifier'])
    const last = worker.mock.calls.at(-1)!
    expect(last[5]?.resumed_thread).toBe('saved-verifier')
    expect(last[5]?.read_paths ?? []).toEqual([])
    expect(last[4]?.attachments ?? []).toEqual([])
    expect(detail().work_items[1]).toMatchObject({ attempts: 2, resumption: 'confirmed' })
    expect(detail().task.grant_id).toBe(task.grant_id)
  } finally {
    vi.unstubAllEnvs()
    await h.close()
    rmSync(inputs, { recursive: true, force: true })
  }
})
