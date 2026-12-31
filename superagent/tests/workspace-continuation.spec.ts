import { expect, it } from 'vitest'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { listWorkspaces, loadWorkspace, recoverWorkspaces } from '../src/cluster/workspace-store.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { BeforePromptFailure, NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import { decideDelivery, deliveryHost, deliveryIdentity, deliveryRuntime } from './fixtures/task-delivery.ts'

const file = 'unit.txt'
const steps: PlanStep[] = [
  { id: 'author', role: 'executor', title: '记录单位', acceptance: '记录正确的单位', depends_on: [], write_paths: [file], output_files: [file] },
  { id: 'check', role: 'verifier', title: '核查', acceptance: '独立核对', depends_on: ['author'] },
]
const ready = { state: 'ready', summary: '记录完毕', delivery: { files: [{ path: file, name: file }], checks: [] } }
const verify = (input: string, directory: string) => {
  const [f] = JSON.parse(input).delivery_candidates
  const evidence = readFileSync(join(directory, file), 'utf8')
  return { state: 'ready', summary: '独立核对', delivery: { files: [], checks: [{ artifact_id: f.id, sha256: f.sha256,
    method: '逐字读取', status: evidence === '0 kg' ? 'passed' : 'failed', evidence }] } }
}

it.each(['missing', 'startup', 'loaded', 'binding', 'sending', 'accepted'] as const)(
  'F03 J27 J32 reconciles the last rework against the actual load result (%s)', async mode => {
    let attempts = 0
    const h = deliveryHost({ async run(role, input, _, _signal, _config, session) {
      const thread_id = session!.resumed_thread ?? role, turn_id = crypto.randomUUID()
      session!.submission?.('starting')
      if (role === 'executor' && ++attempts === 2) {
        expect(session!.resumed_thread).toBe(mode === 'startup' ? undefined : 'executor')
        if (mode === 'loaded') session!.event('session.started', { thread_id })
        if (mode === 'binding') throw new BeforePromptFailure('原会话的动态工具登记记录无法核实，未发送工作项内容。', 'binding_rejected')
        if (mode === 'startup' || mode === 'loaded') throw new BeforePromptFailure('设置模型阶段失败', 'model_rejected')
        if (mode === 'sending' || mode === 'accepted') session!.submission?.(mode)
        throw new NativeSessionUnavailable(thread_id)
      }
      session!.event('session.started', { thread_id })
      if (role === 'verifier') return { thread_id, turn_id, output: verify(input, session!.directory) }
      writeFileSync(join(session!.directory, file), '0 g')
      return { thread_id, turn_id, output: ready }
    } }, undefined, mode === 'startup')
    try {
      const { task, plan } = h.prepare(steps)
      h.effects.start()
      await h.effects.idle()
      const read = () => h.engine.taskGroup(task.id,task.owner)
      const before = read().task
      before.automation = { [plan!.hash]: { reworks: 2, recoveries: {} } }
      h.store.cluster.groups.save(before)
      const key = deliveryIdentity()
      const request = () => h.engine.reworkSteps(task.id, [
        { step_id: 'author', session: mode === 'startup' ? 'new' : 'resume', instruction: '改成正确单位' },
        { step_id: 'check', session: 'new', instruction: '重新读取单位' },
      ],key)
      request(); request()
      await h.effects.idle()
      const id = h.store.tickets.get(task.ticket_ids[0]!)!.assignments.at(-1)!.id
      const unsent = mode === 'missing' || mode === 'startup' || mode === 'loaded' || mode === 'binding'
      if (mode === 'binding') {
        expect(h.dispatcher.recovery(id)).toMatchObject({ error_class: 'unknown' })
        expect(h.dispatcher.recovery(id)?.session_unavailable).toBeUndefined()
      }
      if (unsent) expect(h.dispatcher.recovery(id)).toMatchObject({
        submission: 'not_sent', side_effects: 'none', tool_records_complete: true,
      })
      for (let i=0;i<2;i++) {
        if (i) { await h.reopen(); h.dispatcher.recover() }
        request()
        const result = read()
        expect(result.task.automation![plan!.hash]!.reworks).toBe(unsent ? 2 : 3)
        expect(result.events.filter(e => e.type === 'execution.rework')).toHaveLength(unsent ? 0 : 1)
        expect(result.events.filter(e => e.type === 'execution.rework_not_sent')).toHaveLength(unsent ? 1 : 0)
        if (unsent) expect(result.task.pending_reworks?.[0]?.loading).toEqual([])
        expect(result.task.stage).toBe('waiting_input')
        expect(attempts).toBe(2)
      }
    } finally { await h.close() }
  }, 30000)

it.each(['handoff', 'adapter'] as const)('F03 restart while starting a rework at %s', async phase => {
  let calls = 0
  const h = deliveryHost({ async run() {
    calls++
    return { thread_id: 'author', turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '原始报告' } }
  } })
  try {
    const { task, plan } = h.prepare([{ id: 'author', role: 'executor', title: '记录', acceptance: '提交结果',
      depends_on: [], write_paths: [] }])
    h.effects.start()
    await h.effects.idle()
    await h.reopen()
    const read = () => h.engine.taskGroup(task.id, task.owner)
    const before = read().task
    before.automation = { [plan!.hash]: { reworks: 2, recoveries: {} } }
    h.store.cluster.groups.save(before)
    const key = deliveryIdentity()
    const request = () => h.engine.reworkSteps(task.id, [{ step_id: 'author', session: 'resume', instruction: '核对结果' }], key)
    request()
    // Recreate the two committed crash points with the launch queue stopped.
    const ticket = h.store.tickets.get(task.ticket_ids[0]!)!, pending = ticket.assignments.at(-1)!
    const { runtime, configuration_hash, execution } = ticket.assignments.at(-2)!.native!
    pending.native = { runtime, configuration_hash, execution, state: 'starting', resumption: 'requested' }
    h.store.tickets.save(ticket)
    h.engine.assignmentStarted(ticket.id, pending.id)
    if (phase === 'adapter') h.engine.recordReworkDispatch(ticket.id, pending.id, 'loading')
    for (let i = 0; i < 2; i++) {
      await h.reopen()
      h.dispatcher.recover()
      request()
      h.effects.start()
      await h.effects.idle()
      const after = read(), events = after.events.filter(e => e.type === 'execution.rework')
      expect(after.task.automation![plan!.hash]!.reworks).toBe(phase === 'adapter' ? 3 : 2)
      expect(events).toHaveLength(phase === 'adapter' ? 1 : 0)
      if (phase === 'handoff') expect(after.task.pending_reworks?.[0]?.loading).toEqual([])
      else expect(events[0]!.data.submission).toBe('unknown')
      expect(after.events.filter(e => e.type === 'execution.rework_not_sent')).toHaveLength(phase === 'adapter' ? 0 : 1)
      expect(after.task.stage).toBe('waiting_input')
      expect(calls).toBe(1)
    }
  } finally { await h.close() }
}, 30000)

it.each(['none', 'one', 'both'] as const)(
  'F03 reconciles parallel loads sharing one final rework round (%s sent)', async sent => {
    const calls: string[] = []
    const h = deliveryHost({ async run(_, input, _schema, _signal, _config, session) {
      const thread_id = session!.resumed_thread ?? JSON.parse(input).work_item.id
      if (session!.resumed_thread) {
        calls.push(thread_id)
        session!.submission?.('starting')
        if (sent === 'none' || sent === 'one' && thread_id === 'left') throw new NativeSessionUnavailable(thread_id)
        session!.submission?.('accepted')
      }
      session!.event('session.started', { thread_id })
      return { thread_id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '核对无误' } }
    } })
    try {
      const ids = ['left', 'right']
      const { task, plan } = h.prepare(ids.map(id => ({ id, title: id, role: 'executor', acceptance: '提交结果',
        depends_on: [], write_paths: [] })), undefined, ['native'], 2)
      h.effects.start()
      await h.effects.idle()
      const read = () => h.engine.taskGroup(task.id, task.owner)
      const before = read().task
      before.automation = { [plan!.hash]: { reworks: 2, recoveries: {} } }
      h.store.cluster.groups.save(before)
      h.engine.reworkSteps(task.id, ids.map(step_id => ({ step_id, session: 'resume', instruction: '分别核对' })), deliveryIdentity())
      await h.effects.idle()
      const result = read()
      expect(calls.sort(), result.task.blocker).toEqual(ids)
      expect(result.task.automation![plan!.hash]!.reworks).toBe(sent === 'none' ? 2 : 3)
      expect(result.events.filter(e => e.type === 'execution.rework')).toHaveLength(sent === 'none' ? 0 : 1)
      if (sent === 'none') expect(result.task.pending_reworks?.[0]?.loading).toEqual([])
      else expect(result.task.pending_reworks).toBeUndefined()
    } finally { await h.close() }
  }, 30000)

it.each(['direct', 'isolated', 'replace', 'edit', 'recycled', 'lost-thread'] as const)(
  'J08 checks the actual completed assignment before listing and contacting it (%s)', async mode => {
    let original = '', answers = 0, roster: any, note = ''
    const h = deliveryHost({ async run(role, raw, _, _signal, _config, session) {
      const ctx = JSON.parse(raw), thread_id = session!.resumed_thread ?? role, turn_id = crypto.randomUUID()
      session!.event('session.started', { thread_id })
      const result = (output: unknown) => ({ thread_id, turn_id, output })
      if (ctx.peer_question) {
        answers++
        expect(session!.directory).toBe(original)
        expect(session!.resumed_thread).toBe('executor')
        if (mode === 'isolated') expect(session).toMatchObject({ read_only: true, network_access: false, resourcePaths: [] })
        return result({ answer: readFileSync(join(session!.directory, file), 'utf8') })
      }
      if (role === 'executor') {
        original = session!.directory
        writeFileSync(join(original, file), '0 kg')
        return result(ready)
      }
      if (!ctx.task_members && !ctx.peer_note) {
        if (mode === 'replace') {
          renameSync(original, original + '-retained')
          mkdirSync(original)
          writeFileSync(join(original, file), '0 kg')
        }
        if (mode === 'edit') writeFileSync(join(original, file), '1 kg')
        if (mode === 'lost-thread') {
          const key = h.store.keys('cluster-runtime-session:').find(k => k.endsWith(':author') || k.includes(':author:'))!
          h.store.delete(key)
        }
        if (mode === 'recycled') {
          const w = listWorkspaces(h.store).find(w => w.directory === original)!
          h.store.set('workspace:' + w.id, { ...w, state: 'recycled' })
        }
        return result({ action: 'list_task_members' })
      }
      if (!ctx.peer_note) {
        roster = ctx.task_members[0]
        return result({ message: '@author 计量单位是什么？' })
      }
      note = ctx.peer_note
      return result(verify(raw, session!.directory))
    } }, undefined, mode !== 'direct')
    try {
      const { task } = h.prepare(steps)
      h.effects.start()
      await h.effects.idle()
      const ok = mode === 'direct' || mode === 'isolated'
      const status = h.engine.taskGroup(task.id, task.owner)
      expect(roster, JSON.stringify([note, status.task.blocker])).toMatchObject({ step_id: 'author', contactable: ok })
      expect(answers).toBe(ok ? 1 : 0)
      if (ok) {
        expect(note).toContain('0 kg')
        expect(status.events.filter(e => e.type === 'collaboration.peer_reply')).toHaveLength(1)
        expect(decideDelivery(h, task.id).task.stage).toBe('completed')
      } else {
        expect(roster.reason).toBeTruthy()
        expect(note).toContain(roster.reason)
        expect(status.events.filter(e => e.type === 'collaboration.peer_reply')).toHaveLength(0)
      }
    } finally { await h.close() }
  })

it.each(['direct', 'isolated', 'restart', 'write', 'late-write', 'restored', 'replace', 'input', 'late', 'revoke', 'unknown', 'pending'] as const)(
  'J11 checks paused attempt and late receipt before reusing a tree (%s)', async mode => {
    const entered = Promise.withResolvers<void>(), calls: string[] = []
    const adapter: Reasoner = { async run(role, input, _, signal, _config, session) {
      const thread_id = session!.resumed_thread ?? role, turn_id = crypto.randomUUID()
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      session!.submission?.('accepted')
      if (role === 'verifier') return { thread_id, turn_id, output: verify(input, session!.directory) }
      calls.push(session!.directory)
      if (calls.length === 1) {
        if (mode === 'write') writeFileSync(join(session!.directory, file), 'draft')
        if (mode === 'restored') writeFileSync(join(session!.directory, 'outside'), 'unapproved')
        entered.resolve()
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        if (mode === 'late-write') writeFileSync(join(session!.directory, file), 'draft')
        if (mode === 'restored') rmSync(join(session!.directory, 'outside'))
        return { thread_id, turn_id: mode === 'late' ? 'wrong' : turn_id, output: { state: 'ready', summary: '迟到答复' } }
      }
      expect(session!.resumed_thread).toBe('executor')
      if (mode === 'write') {
        expect(readFileSync(join(session!.directory, file), 'utf8')).toBe('draft')
        expect(JSON.parse(input).paused_files).toMatchObject([{ path: file, state: 'modified', bytes: 5 }])
      }
      writeFileSync(join(session!.directory, file), '0 kg')
      return { thread_id, turn_id, output: ready }
    } }
    const h = deliveryHost(adapter, undefined, mode !== 'direct')
    let live: ReturnType<typeof deliveryRuntime> = h, store = h.store
    try {
      writeFileSync(join(h.directory, file), 'before')
      const { task } = h.prepare(steps), read = () => live.engine.taskGroup(task.id, task.owner)
      h.effects.start()
      await entered.promise
      h.engine.pauseTaskExecution(task.id, { expected_version: read().task.version }, deliveryIdentity())
      await h.effects.idle()
      if (mode === 'restart') {
        await h.close(true)
        store = new Store(h.filename)
        recoverWorkspaces(store)
        live = deliveryRuntime(store, adapter)
        live.dispatcher.recover()
        live.effects.start()
      }
      const original = store.tickets.get(task.ticket_ids[0]!)!, a = original.assignments[0]!
      expect(a.native?.late_receipt?.summary).toBe('迟到答复')
      if (mode === 'replace') { renameSync(calls[0]!, calls[0] + '-old'); mkdirSync(calls[0]!) }
      if (mode === 'input') writeFileSync(join(h.directory, file), 'external')
      if (mode === 'revoke') store.cluster.grants.revoke(task.grant_id!, new Date().toISOString())
      if (mode === 'unknown') { a.native!.exit_unknown = true; store.tickets.save(original) }
      if (mode === 'pending') store.set('native-peer-pending:' + a.id, { question_id: 'open' })
      const eligible = read().resume_check
      const ok = ['direct', 'isolated', 'restart', 'write'].includes(mode)
      expect(eligible?.ok, JSON.stringify([eligible, live.dispatcher.recovery(a.id)])).toBe(ok)
      const request = { expected_version: read().task.version }, key = deliveryIdentity()
      const resume = () => live.engine.resumeTaskExecution(task.id, request, key)
      if (ok) { resume(); resume() } else expect(resume).toThrow()
      await live.effects.idle()
      expect(calls, read().task.blocker).toEqual(ok ? [calls[0], calls[0]] : [calls[0]])
      expect(readFileSync(join(h.directory, file), 'utf8')).toBe(ok ? '0 kg' : mode === 'input' ? 'external' : 'before')
      if (ok && a.native?.workspace) {
        const current = store.tickets.get(original.id)!.assignments.at(-1)!
        expect(loadWorkspace(store, a.native.workspace.id).key).toBe(current.id)
        expect(current.native?.resumption).toBe('confirmed')
      }
      if (mode === 'late-write') expect(readFileSync(join(calls[0]!, file), 'utf8')).toBe('draft')
    } finally {
      if (live === h) await h.close()
      else {
        live.dispatcher.close(); await live.effects.drain(); store.close()
        rmSync(dirname(h.filename), { recursive: true, force: true, maxRetries: 4 })
      }
    }
  })

it.each(['restart', 'edits', 'delete', 'late-write', 'external', 'replace', 'unauthorized', 'baseline', 'project', 'revoke',
  'wrong-turn', 'exit-unknown', 'unclosed', 'opaque', 'sending', 'before-send'] as const)(
  'J11 rechecks approved partial work and closed tool receipts on the same private tree (%s)', async mode => {
    const entered = Promise.withResolvers<void>(), calls: string[] = []
    let sends = 0
    const adapter: Reasoner = { async run(role, input, _, signal, _config, session) {
      const thread_id = session!.resumed_thread ?? role, turn_id = crypto.randomUUID()
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      if (role === 'verifier') return { thread_id, turn_id, output: verify(input, session!.directory) }
      const root = session!.directory
      calls.push(root)
      if (mode === 'before-send' && calls.length === 2) writeFileSync(join(root, 'notes'), 'replaced')
      session!.submission?.('sending')
      sends++
      if (mode !== 'sending') session!.submission?.('accepted')
      if (calls.length === 1) {
        const changes = [{ path: 'removed', kind: { type: 'delete' } }]
        if (mode !== 'delete') changes.push({ path: 'notes', kind: { type: 'update' } }, { path: 'extra/new', kind: { type: 'add' } })
        const item = { type: 'fileChange', id: 'edit', changes }
        const audited = ['edits', 'delete', 'unclosed'].includes(mode)
        if (audited) session!.event('item/started', { item })
        if (mode !== 'delete') {
          writeFileSync(join(root, 'notes'), 'partial')
          mkdirSync(join(root, 'extra'))
          writeFileSync(join(root, 'extra/new'), 'new file')
        }
        rmSync(join(root, 'removed'))
        if (mode === 'unauthorized') writeFileSync(join(root, 'outside'), 'unapproved')
        if (audited && mode !== 'unclosed') session!.event('item/completed', { item: { ...item, status: 'completed' } })
        if (mode === 'opaque') {
          const command = { type: 'commandExecution', id: 'unknown' }
          session!.event('item/started', { item: command })
          session!.event('item/completed', { item: { ...command, status: 'completed' } })
        }
        entered.resolve()
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        if (mode === 'late-write') writeFileSync(join(root, 'notes'), 'late')
        return { thread_id, turn_id: mode === 'wrong-turn' ? 'other' : turn_id, output: ready }
      }
      expect(session!.resumed_thread).toBe('executor')
      const receipt = JSON.parse(input).paused_files
      expect(existsSync(join(root, 'removed'))).toBe(false)
      expect(receipt).toContainEqual(expect.objectContaining({ path: 'removed', state: 'deleted' }))
      writeFileSync(join(root, 'removed'), 'before')
      if (mode !== 'delete') {
        expect(receipt).toContainEqual(expect.objectContaining({ path: 'notes', state: 'modified' }))
        expect(receipt).toContainEqual(expect.objectContaining({ path: 'extra/new', state: 'added' }))
        expect(receipt).toContainEqual(expect.objectContaining({ path: 'extra', kind: 'directory' }))
        expect(readFileSync(join(root, 'notes'), 'utf8')).toBe('partial')
        expect(readFileSync(join(root, 'extra/new'), 'utf8')).toBe('new file')
        writeFileSync(join(root, 'notes'), 'before')
        rmSync(join(root, 'extra/new'))
        rmSync(join(root, 'extra'), { recursive: true })
      }
      writeFileSync(join(root, file), '0 kg')
      return { thread_id, turn_id, output: ready }
    } }
    const h = deliveryHost(adapter, undefined, true)
    let live: ReturnType<typeof deliveryRuntime> = h, store = h.store
    try {
      for (const name of ['notes', 'removed', 'outside']) writeFileSync(join(h.directory, name), 'before')
      const { task } = h.prepare([{ ...steps[0]!, write_paths: [file, 'notes', 'removed', 'extra'] }, steps[1]!])
      const read = () => live.engine.taskGroup(task.id, task.owner)
      h.effects.start()
      await entered.promise
      h.engine.pauseTaskExecution(task.id, { expected_version: read().task.version }, deliveryIdentity())
      await h.effects.idle()
      if (mode === 'restart') {
        await h.close(true)
        store = new Store(h.filename)
        recoverWorkspaces(store)
        live = deliveryRuntime(store, adapter)
        live.dispatcher.recover()
        live.effects.start()
      }
      const ticket = store.tickets.get(task.ticket_ids[0]!)!, a = ticket.assignments[0]!
      const work = loadWorkspace(store, a.native!.workspace!.id)
      expect(work.directory).toBe(calls[0])
      for (const name of ['notes', 'removed', 'outside']) expect(readFileSync(join(h.directory, name), 'utf8')).toBe('before')
      if (mode === 'external') writeFileSync(join(work.directory, 'notes'), 'external')
      if (mode === 'replace') {
        renameSync(join(work.directory, 'notes'), join(dirname(work.directory), 'old'))
        writeFileSync(join(work.directory, 'notes'), 'partial')
      }
      if (mode === 'baseline') writeFileSync(join(work.worktree!.privateDir, 'index'), 'changed')
      if (mode === 'project') writeFileSync(join(h.directory, 'notes'), 'changed')
      if (mode === 'revoke') store.cluster.grants.revoke(task.grant_id!, new Date().toISOString())
      if (mode === 'exit-unknown') { a.native!.exit_unknown = true; store.tickets.save(ticket) }
      const ok = ['restart', 'edits', 'delete'].includes(mode), launch = ok || mode === 'before-send'
      const status = read().resume_check
      expect(status?.ok, JSON.stringify([status, live.dispatcher.recovery(a.id)])).toBe(launch)
      const request = { expected_version: read().task.version }, key = deliveryIdentity()
      const resume = () => live.engine.resumeTaskExecution(task.id, request, key)
      if (launch) { resume(); resume() } else expect(resume).toThrow()
      await live.effects.idle()
      expect(calls, read().task.blocker).toEqual(launch ? [work.directory, work.directory] : [work.directory])
      expect(sends).toBe(ok ? 2 : 1)
      expect(existsSync(join(h.directory, file)), read().task.blocker).toBe(ok)
      if (ok) {
        expect(readFileSync(join(h.directory, file), 'utf8')).toBe('0 kg')
        expect(store.tickets.get(ticket.id)!.assignments.at(-1)?.native?.resumption).toBe('confirmed')
      }
    } finally {
      if (live === h) await h.close()
      else {
        live.dispatcher.close(); await live.effects.drain(); store.close()
        rmSync(dirname(h.filename), { recursive: true, force: true, maxRetries: 4 })
      }
    }
  })

it.each(['direct', 'isolated', 'revoked', 'unknown', 'lost', 'pending'] as const)(
  'J27 J32 reserves the last rework only once and refuses unsafe continuations (%s)', async mode => {
    const calls: (string | undefined)[] = []
    const h = deliveryHost({ async run(role, input, _, _signal, _config, session) {
      const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
      session!.event('session.started', { thread_id })
      if (role === 'verifier') return { thread_id, turn_id, output: verify(input, session!.directory) }
      calls.push(session!.resumed_thread)
      if (calls.length > 1 && mode === 'unknown') { session!.submission?.('sending'); throw new Error('lost submission') }
      writeFileSync(join(session!.directory, file), calls.length === 1 ? '0 g' : '0 kg')
      return { thread_id, turn_id, output: ready }
    } }, undefined, mode !== 'direct' && mode !== 'lost')
    try {
      const { task, plan } = h.prepare(steps), read = () => h.engine.taskGroup(task.id, task.owner)
      h.effects.start()
      await h.effects.idle()
      const before = read().task, author = h.store.tickets.get(task.ticket_ids[0]!)!.assignments[0]!
      before.automation = { [plan!.hash]: { reworks: 2, recoveries: {} } }
      h.store.cluster.groups.save(before)
      const count = () => read().task.automation![plan!.hash]!.reworks
      const key = deliveryIdentity()
      const request = (session: 'resume' | 'prefer_resume' | 'new') => h.engine.reworkSteps(task.id, [
        { step_id: 'author', session, instruction: '调整单位' }, { step_id: 'check', session: 'new', instruction: '再核对' },
      ], key)
      if (mode === 'pending') h.store.set('native-peer-pending:' + author.id, { question_id: 'open' })
      if (mode === 'lost') h.store.delete(h.store.keys('cluster-runtime-session:').find(k => k.includes(':author:'))!)
      if (mode !== 'direct') {
        expect(() => request('resume')).toThrow()
        expect(count()).toBe(2)
        expect(read().task).toEqual(before)
        expect(read().events.some(e => e.type === 'execution.rework')).toBe(false)
        if (mode === 'lost' || mode === 'pending') return
      }
      const policy = mode === 'direct' ? 'resume' : mode === 'isolated' ? 'prefer_resume' : 'new'
      request(policy); request(policy)
      if (mode === 'revoked') h.store.cluster.grants.revoke(task.grant_id!, new Date().toISOString())
      await h.effects.idle()
      request(policy)
      expect(calls, read().task.blocker).toHaveLength(mode === 'revoked' ? 1 : 2)
      expect(count()).toBe(mode === 'revoked' ? 2 : 3)
      const starts = read().events.filter(e => e.type === 'execution.rework')
      expect(starts).toHaveLength(mode === 'revoked' ? 0 : 1)
      if (mode === 'unknown') {
        expect(starts[0]!.data.phase).toBe('adapter')
        expect(h.dispatcher.recovery(String(starts[0]!.data.assignment_id))).toMatchObject({
          submission: 'sending', side_effects: 'external_or_unknown',
        })
      }
      if (mode === 'direct' || mode === 'isolated') {
        expect(calls[1]).toBe(mode === 'direct' ? author.native!.thread_id : undefined)
        expect(readFileSync(join(h.directory, file), 'utf8')).toBe('0 kg')
        expect(decideDelivery(h, task.id).task.stage).toBe('completed')
      }
    } finally { await h.close() }
  })
