/** Real assignment lifecycle and SQLite receipts, controlled adapter calls only. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { admitQuestion, peerBudget, peerBudgetKey } from '../src/cluster/peer-limits.ts'
import { reportAssistantText } from '../src/cluster/progress-broadcast.ts'
import { deliveryHost, deliveryIdentity as user } from './fixtures/task-delivery.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0)) await close()
})
const step = (id: string, ...depends_on: string[]) => ({ id, title: id, role: 'executor', depends_on, acceptance: '独立核查接口', write_paths: [] })
const ready = (summary: string) => ({ state: 'ready', summary })
const delivered = { state: 'delivered', code: 'runtime_accepted', message: '已送达' } as const

it('persists the original per-attempt quota, wait and duplicate fingerprints across reconstruction and restart', () => {
  const directory = mkdtempSync(join(tmpdir(), 'peer-budget-')), path = join(directory, 'state.sqlite')
  let store = new Store(path)
  try {
    const cfg = new ClusterSettings(store)
    cfg.saveCollaboration({ ...cfg.collaboration(), questions: 2, wait_seconds: 18 }, user())
    const record = vi.fn()
    expect(admitQuestion(store, 'attempt', 'hash-1', record)).toBeUndefined()
    expect(() => admitQuestion(store, 'attempt', 'failed', () => { throw new Error('event rollback') })).toThrow('rollback')
    cfg.saveCollaboration({ ...cfg.collaboration(), questions: 0, wait_seconds: 120 }, user())
    expect(peerBudget(store, 'attempt')).toMatchObject({ questions: 2, wait_seconds: 18, accepted: ['hash-1'] })
    store.close()
    store = new Store(path)
    expect(admitQuestion(store, 'attempt', 'hash-1', record)).toContain('相同问题')
    expect(admitQuestion(store, 'attempt', 'hash-2', record)).toBeUndefined()
    expect(admitQuestion(store, 'attempt', 'hash-3', record)).toContain('提问上限')
    expect(peerBudget(store, 'attempt')).toMatchObject({ questions: 2, wait_seconds: 18, accepted: ['hash-1', 'hash-2'] })
    expect(admitQuestion(store, 'next', 'hash-1', record)).toContain('已关闭')
    expect(peerBudget(store, 'next')).toMatchObject({ questions: 0, wait_seconds: 120, accepted: [] })
    expect(record).toHaveBeenCalledTimes(2)
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
})

function workers(rejectRecipient?: string) {
  const done = Promise.withResolvers<void>()
  const sessions = new Map<string, ReasoningConfiguration>()
  const inbox: { id: string; text: string; check?: () => void }[] = []
  const h = deliveryHost({ supportsSteering: true,
    capabilities: { steer: 'native', intermediate: 'native', attribution: 'unknown', streaming: false },
    async run(_, input, _schema, signal, config, session, observe) {
      const id = JSON.parse(input).work_item.id, thread_id = 't-' + id, turn_id = 'turn-' + id
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      observe?.({ thread_id, turn_id, async steer(text, _files, context) {
        if (!context?.peer_question) throw new Error('not a peer turn')
        context.peer_check?.()
        if (id === rejectRecipient) throw new Error('controlled backfill refusal')
        inbox.push({ id, text, check: context.peer_check })
        return delivered
      } })
      sessions.set(id, config!)
      const cancel = Promise.withResolvers<void>()
      signal.addEventListener('abort', () => cancel.resolve(), { once: true })
      await Promise.race([done.promise, cancel.promise])
      return { thread_id, turn_id, output: ready(id) }
    } })
  cleanup.push(async () => { done.resolve(); await h.effects.idle(); await h.close() })
  const limits = (settings: Partial<ReturnType<ClusterSettings['collaboration']>>) =>
    h.settings.saveCollaboration({ ...h.settings.collaboration(), ...settings }, user())
  const ask = (id: string, text: string) => expect(sessions.get(id)!.on_peer_text!(text, 't-' + id)).toBe(true)
  const messages = (id: string) => inbox.filter(row => row.id === id).map(row => row.text)
  const questions = (id: string) => messages(id).filter(text => text.includes('来自其他成员'))
  const until = (fn: () => unknown) => vi.waitFor(fn, { timeout: 5000 })
  const start = async (...names: string[]) => {
    const { task } = h.prepare(names.map(id => step(id)), undefined, ['native'], names.length)
    h.effects.start()
    await until(() => expect(names.every(id => sessions.has(id))).toBe(true))
    return {
      cancel: () => h.engine.stopTaskGroup(task.id, { expected_version: h.engine.taskGroup(task.id, 'local-owner').task.version }, user()),
      events: () => h.store.cluster.events.list(0, task.id, 2000).filter(e => e.type.startsWith('collaboration.peer_')),
      budget: (name: string) => peerBudget(h.store, h.store.tickets.get(task.ticket_ids[names.indexOf(name)]!)!.assignments.at(-1)!.id),
    }
  }
  return { h, sessions, start, ask, until, limits, messages, questions, inbox }
}

it('records a failed answer handoff separately and never replays it or charges another question', async () => {
  const w = workers('a')
  const task = await w.start('a', 'b')
  w.ask('a', '@b 字段？')
  await w.until(() => expect(w.questions('b')).toHaveLength(1))
  w.ask('b', '@a 字段类型为文本')
  await w.sessions.get('a')!.wait_for_peer!()
  expect(task.events().map(e => e.type)).toEqual(['collaboration.peer_question', 'collaboration.peer_reply', 'collaboration.peer_unavailable'])
  expect(task.events().at(-1)?.data).toMatchObject({ question_id: task.events()[0]?.data.question_id, text: expect.stringContaining('未确认送达') })
  expect(task.budget('a').accepted).toHaveLength(1)
  expect(w.questions('b')).toHaveLength(1)
})

it('rejects self, duplicate, reciprocal and third-party requests, then restores asking after an answer', async () => {
  const w = workers()
  w.limits({ questions: 1 })
  const task = await w.start('a', 'b', 'c')
  reportAssistantText(w.sessions.get('a'), true, '@b 用户引导？', 't-a')
  w.ask('a', '@a 自己？')
  w.ask('a', '@b 字段？')
  await w.until(() => expect(w.questions('b')).toHaveLength(1))
  w.ask('a', '@b 字段？')
  w.ask('b', '@a 交叉提问？')
  w.ask('b', '@c 递归？')
  await w.sessions.get('b')!.wait_for_peer!()
  expect(w.messages('b').join('')).toMatch(/先处理已有问题/)
  expect(w.messages('b').join('')).toMatch(/不能转问/)
  expect(task.budget('b').accepted).toHaveLength(0)
  expect(task.budget('a').accepted).toHaveLength(1)
  w.ask('b', '@a 这是字段名')
  await w.sessions.get('a')!.wait_for_peer!()
  w.ask('b', '@c 递归？')
  await w.until(() => expect(w.questions('c')).toHaveLength(1))
  w.ask('c', '@b 完成')
  await w.sessions.get('b')!.wait_for_peer!()
  expect(task.budget('b').accepted).toHaveLength(1)
  expect(task.events().map(e => e.data.text)).toEqual(['字段？', '这是字段名', '递归？', '完成'])
}, 16000)

it('waits for each outstanding question id even when the last answer arrives first', async () => {
  const w = workers(), task = await w.start('a', 'b', 'c')
  w.ask('a', '@b 字段一？')
  w.ask('a', '@c 字段二？')
  let finished = false
  const flushed = w.sessions.get('a')!.wait_for_peer!().then(() => { finished = true })
  await w.until(() => expect(w.questions('c')).toHaveLength(1))
  w.ask('c', '@a 第二项')
  await w.until(() => expect(w.messages('a').join('')).toContain('第二项'))
  expect(finished).toBe(false)
  w.ask('b', '@a 第一项')
  await flushed
  expect(w.messages('a').join('')).toContain('第一项')
  const events = task.events()
  expect(events[2]?.data.question_id).toBe(events[1]?.data.question_id)
  expect(events[3]?.data.question_id).toBe(events[0]?.data.question_id)
}, 16000)

it('shares FIFO slots across tasks, wakes on increase and drains on decrease or cancellation', async () => {
  const w = workers()
  w.limits({ peer_slots: 1 })
  const first = await w.start('a', 'b'), second = await w.start('c', 'd'), third = await w.start('e', 'f')
  w.ask('a', '@b 首个？')
  w.ask('c', '@d 第二？')
  w.ask('e', '@f 第三？')
  await w.until(() => expect(w.questions('b')).toHaveLength(1))
  expect(second.events()).toHaveLength(1)
  expect(third.events()).toHaveLength(1)
  expect(w.questions('d')).toHaveLength(0)
  w.limits({ peer_slots: 2 })
  await w.until(() => expect(w.questions('d')).toHaveLength(1))
  expect(w.questions('f')).toHaveLength(0)
  w.limits({ peer_slots: 1 })
  w.ask('d', '@c 已答第二')
  await w.sessions.get('c')!.wait_for_peer!()
  expect(w.questions('f')).toHaveLength(0)
  first.cancel()
  await w.until(() => expect(w.questions('f')).toHaveLength(1))
  expect(w.inbox.find(row => row.id === 'b')!.check).toThrow()
  w.ask('f', '@e 已答第三')
  await w.sessions.get('e')!.wait_for_peer!()
  expect(third.events().map(e => e.data.text)).toEqual(['第三？', '已答第三'])
}, 22000)

it('counts queue time from admission and never extends the attempt deadline or submits expired work', async () => {
  const w = workers()
  w.limits({ peer_slots: 1 })
  const first = await w.start('a', 'b')
  w.limits({ questions: 1, wait_seconds: 15 })
  const other = await w.start('c', 'd')
  w.ask('a', '@b 稍等？')
  await w.until(() => expect(w.questions('b')).toHaveLength(1))
  w.ask('c', '@d 排队中？')
  expect(other.events()).toHaveLength(1)
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now + 16000)
  w.limits({ questions: 8, wait_seconds: 180, peer_slots: 2 })
  await w.sessions.get('c')!.wait_for_peer!()
  vi.restoreAllMocks()
  expect(other.events().map(e => e.data.text)).toEqual(['排队中？', '成员答疑超时。'])
  expect(w.messages('c').join('')).toContain('超时')
  expect(w.questions('d')).toEqual([])
  expect(other.budget('c')).toMatchObject({ questions: 1, wait_seconds: 15 })
  expect(other.budget('c').accepted).toHaveLength(1)
  expect(first.budget('a').wait_seconds).toBe(90)
  w.ask('c', '@d 再问？')
  await w.sessions.get('c')!.wait_for_peer!()
  expect(w.messages('c').join('')).toContain('提问上限')
  w.ask('b', '@a 已答首问')
  await w.sessions.get('a')!.wait_for_peer!()
}, 22000)

it('uses zero only for initiating a question and permits an approved completed worker to answer', async () => {
  const seen: string[] = []
  const h = deliveryHost({ async run(_, input, _schema, _signal, _config, session) {
    const data = JSON.parse(input)
    if (data.peer_question) return { thread_id: session!.resumed_thread!, turn_id: 'answer', output: { answer: '零额度可答复' } }
    const id = data.work_item.id
    if (id === 'first') h.settings.saveCollaboration({ ...h.settings.collaboration(), questions: 1 }, user())
    if (data.peer_note) seen.push(data.peer_note)
    return { thread_id: id, turn_id: crypto.randomUUID(), output: id === 'second' && !data.peer_note
      ? { message: '@first 入口？' } : ready('完成') }
  } })
  cleanup.push(() => h.close())
  h.settings.saveCollaboration({ ...h.settings.collaboration(), questions: 0 }, user())
  const { task } = h.prepare([step('first'), step('second', 'first')])
  h.effects.start()
  await h.effects.idle()
  expect(seen).toEqual([expect.stringContaining('零额度可答复')])
  const attempt = h.store.tickets.get(task.ticket_ids[0]!)!.assignments.at(-1)!
  expect(h.store.get(peerBudgetKey(attempt.id))).toMatchObject({ questions: 0, accepted: [] })
})

it('blocks proactive live questions at zero without spending a slot or injecting a question action', async () => {
  const w = workers()
  w.limits({ questions: 0 })
  const task = await w.start('a', 'b')
  w.ask('a', '@b 入口？')
  await w.sessions.get('a')!.wait_for_peer!()
  expect(w.messages('a').join('')).toContain('已关闭')
  expect(w.questions('b')).toHaveLength(0)
  expect(task.events()).toEqual([])
  expect(task.budget('a').accepted).toEqual([])
  expect(w.sessions.get('a')!.context_protocol).not.toContain('@step_id')
}, 16000)
