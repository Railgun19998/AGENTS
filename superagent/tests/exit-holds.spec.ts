import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { TaskProjects } from '../src/cluster/projects.ts'
import { digest } from '../src/cluster/engine.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'
import { enableRuntimePool, nativeOwnerKey, useNativeRuntime } from '../src/cluster/runtime-pool.ts'
import { exitHoldKey, retiredExitHold, type ExitHold } from '../src/executor/exit-holds.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const before = '2026-05-01T10:00:00Z', boot = Date.parse('2026-05-01T11:00:00Z'), after = '2026-05-01T12:00:00Z'
const close: (() => void | Promise<void>)[] = []
afterEach(async () => { vi.restoreAllMocks(); for (const fn of close.splice(0)) await fn() })

function fixture(store = new Store(':memory:'), runtime = 'codex_app_server') {
  if (store.path === ':memory:') close.push(() => store.close())
  const pool = enableRuntimePool(store)
  close.unshift(() => pool.close())
  const scope = 'old:worker:agent:edit'
  const execution = { envelope_id: 'env', grant_id: 'g', plan_id: 'plan' }
  const native = { runtime, execution, state: 'interrupted' }
  const ticket = { id: 't', decisionId: 'd', cluster: { taskGroupId: 'old', stepId: 'edit' }, ended: { at: after, outcome: 'stopped' },
    assignments: [
      { id: 'first', state: 'ended', endedReason: 'retried', native: { ...native, thread_id: 'thread', turn_id: 'turn', last_activity: before } },
      { id: 'retry', state: 'ended', startedAt: after, endedAt: after, resumeThreadId: 'thread',
        native: { ...native, exit_unknown: true, resumption: 'unconfirmed', diagnostic: { code: 'runtime_failed' } } },
    ] }
  const insert = (table: string, value: { id: string }) =>
    store.db.prepare('INSERT INTO ' + table + ' (id, value) VALUES (?,?)').run(value.id, JSON.stringify(value))
  const group = { id: 'old', trigger_id: 'tr', stage: 'cancelled', owner: 'local-owner', project_id: 'delivery-project' }
  const grant = { id: 'g', task_group_id: 'old', revoked_at: after, envelope_hash: 'eh', plan_hash: 'ph' }
  const envelope = { id: 'env', task_group_id: 'old', hash: 'eh', plan_hash: 'ph', environment: { kind: 'conda' },
    bindings: [{ step_id: 'edit', configuration: { agent: { id: 'agent', runtime } } }] }
  insert('ticket', ticket)
  insert('cluster_task_group', group)
  insert('cluster_grant', grant)
  insert('cluster_envelope', envelope)
  const event = (type: string, assignment_id: string, at: string) => store.cluster.events.add({
    type, version: 1, task_group_id: 'old', at, data: { ticket_id: 't', assignment_id,
      ...type === 'native.session.turn' && { thread_id: 'thread', turn_id: 'turn' } } })
  event('native.session.turn', 'first', before)
  event('native.recovery', 'retry', after)
  const owner = nativeOwnerKey(runtime, 'thread')
  store.set(owner, { token: 'original' })
  store.set('cluster-runtime-session:' + scope + ':binding', { thread_id: 'thread', assignment_id: 'first', completed: false })
  store.set('native-recovery:retry', { error_class: 'unknown',
    audit: { readonly: 0, local: 0, unknown: 0, pending: 0, verified_files: 0 } })
  const hold: ExitHold = { ticket: 't', paths: [], resources: [] }
  const released = (epoch = boot) => retiredExitHold(store, hold, 'retry', 'current', () => false, () => false, epoch)
  const pidOwner = (pid: number) => {
    store.set(owner, { token: 'original', pid })
    hold.prior_owner = digest({ key: owner, token: 'original', pid })
  }
  return { store, pool, scope, owner, hold, released, pidOwner, event }
}

it('distinguishes an OS restart from a host restart without erasing the old lease or receipt', () => {
  const { store, owner, hold, released } = fixture()
  expect(released(0)).toBe(false)
  expect(released(boot - 7200000)).toBe(false)
  expect(released()).toBe(true)
  expect(released(boot + 7200000)).toBe(true)
  expect(retiredExitHold(store, hold, 'retry', 'old', () => false, () => false, boot)).toBe(false)
  expect(store.get(owner)).toEqual({ token: 'original' })
  expect(store.tickets.get('t')!.assignments[1]!.native?.exit_unknown).toBe(true)
})

it.each(['antigravity_cli', 'claude_cli'])('rechecks the actual %s owner, never its environment launcher', runtime => {
  const { released, pidOwner, store, owner } = fixture(undefined, runtime)
  expect(released(0)).toBe(false)
  expect(released()).toBe(true)
  pidOwner(165)
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => true)
  expect(released(0)).toBe(false)
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }) })
  expect(released()).toBe(false)
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  expect(released(0)).toBe(true)
  store.set('cluster-native-child-lease:pending', { assignment_id: 'first' })
  expect(released()).toBe(false)
  store.delete('cluster-native-child-lease:pending')
  store.set(owner, { token: 'replacement', pid: 165 })
  expect(released(0)).toBe(false)
})

it.each(['codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh'])('recognises a conclusively dead %s instance after host loss, independently of its turn outcome', runtime => {
  const { released, store, owner } = fixture(undefined, runtime)
  const ticket = store.tickets.get('t')!, attempt = ticket.assignments.at(-1)!
  const process_instance = crypto.randomUUID()
  Object.assign(attempt.native!, { thread_id: 'thread', turn_id: 'recovered', resumption: 'confirmed' })
  store.tickets.save(ticket)
  store.set(owner, { token: 'original', pid: 1982, instance: process_instance })
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  expect(released(0)).toBe(false)
  store.cluster.events.add({ type: 'native.session.started', version: 1, task_group_id: 'old', at: after,
    data: { ticket_id: 't', assignment_id: 'retry', step_id: 'edit', thread_id: 'thread', process_instance } })
  expect(released(0)).toBe(true)
  probe.mockImplementation(() => true)
  expect(released(0)).toBe(false)
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  store.set(owner, { token: 'replacement', pid: 1982, instance: crypto.randomUUID() })
  expect(released(0)).toBe(false)
  expect(store.tickets.get('t')!.assignments.at(-1)!.native!.exit_unknown).toBe(true)
})

it('rechecks an uncertain shutdown in the same host without permitting a new turn on the old thread', async () => {
  const { released, store, owner, pool, scope } = fixture()
  const ticket = store.tickets.get('t')!, attempt = ticket.assignments.at(-1)!
  Object.assign(attempt.native!, { thread_id: 'thread', turn_id: 'turn-2', resumption: 'confirmed' })
  store.tickets.save(ticket)
  store.delete(owner)
  const create = () => ({ recoveryPid: 1982, healthy: () => true, async close() { throw Error('cleanup interrupted') } })
  const lease = pool.acquire(scope, 'codex_app_server:worker', 'thread', create)
  const process_instance = lease.observeExit('thread')!.process_instance
  store.cluster.events.add({ type: 'native.session.started', version: 1, task_group_id: 'old', at: after,
    data: { ticket_id: 't', assignment_id: 'retry', step_id: 'edit', thread_id: 'thread', process_instance } })
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => true)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await expect(lease.release()).rejects.toThrow('退出未确认')
  expect(released(0)).toBe(false)
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  expect(released(0)).toBe(true)
  expect(() => pool.acquire(scope, 'codex_app_server:worker', 'thread', create)).toThrow('退出未确认')
  expect(store.cluster.events.recent('old').some(e => e.type === 'native.session.released')).toBe(false)
})

it.each(['running', 'grant', 'child', 'scope', 'peer', 'active', 'resident', 'replacement', 'activity',
  'turn', 'audit', 'request', 'docker', 'draining', 'missing-session', 'missing-owner'])('preserves the conflict on %s', reason => {
  const { store, pool, scope, owner, event, released } = fixture()
  const t = store.tickets.get('t')!, g = store.cluster.groups.get('old')!
  const run = (sql: string) => store.db.exec(sql)
  switch (reason) {
    case 'running': g.stage = 'running'; store.cluster.groups.save(g); break
    case 'draining': g.draining_assignments = ['retry']; store.cluster.groups.save(g); break
    case 'grant': run("UPDATE cluster_grant SET value=json_remove(value,'$.revoked_at')"); break
    case 'child': store.set('cluster-native-child-lease:1', { assignment_id: 'first' }); break
    case 'scope': store.set('cluster-native-child-lease:1', { scope_id: scope }); break
    case 'peer': store.set('native-peer-pending:retry', { question_id: 'q' }); break
    case 'active': t.assignments[0]!.state = 'running'; store.tickets.save(t); break
    case 'resident': vi.spyOn(pool, 'hasNativeOwner').mockReturnValue(true); break
    case 'replacement': store.delete(owner); store.set(owner, { token: 'new' }); break
    case 'activity': event('native.item/completed', 'first', after); break
    case 'turn': event('native.session.turn', 'retry', after); break
    case 'audit': store.set('native-recovery:retry', { error_class: 'unknown', audit: {} }); break
    case 'request': run("UPDATE ticket SET value=json_set(value, '$.assignments[0].native.requests',json('[{\"state\":\"pending\"}]'))"); break
    case 'docker': run("UPDATE cluster_envelope SET value=json_set(value, '$.environment.kind','docker')"); break
    case 'missing-session': store.delete('cluster-runtime-session:' + scope + ':binding'); break
    case 'missing-owner': store.delete(owner); break
  }
  expect(released()).toBe(false)
})

it.each(['started', 'turn', 'pending'])('releases an interrupted worker claim without resuming it (%s)', async phase => {
  const calls: string[] = []
  const h = deliveryHost({ async run(_, raw, _schema, signal, config, session) {
    const id = JSON.parse(raw).work_item.id
    calls.push(id)
    if (id === 'other') return { thread_id: id, turn_id: id, output: { state: 'ready', summary: '完成' } }
    const lease = await useNativeRuntime(config, 'codex', 'mock', signal, undefined,
      () => ({ recoveryPid: 1982, healthy: () => true, async close() { throw Error('cleanup interrupted') } }))
    lease.confirm('original')
    session!.event('session.started', { thread_id: 'original' })
    if (phase !== 'started') session!.event('session.turn', { thread_id: 'original', turn_id: 'turn' })
    if (phase === 'pending') session!.event('item/started', { threadId: 'original', turnId: 'turn',
      item: { type: 'commandExecution', id: 'pending', status: 'inProgress' } })
    await lease.release()
    throw Error('expected unknown exit')
  } })
  const pool = enableRuntimePool(h.store)
  close.push(async () => { await pool.close(); await h.close() })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => true)
  const step = { id: 'first', title: '原工作项', role: 'executor' as const, acceptance: '核对', depends_on: [], write_paths: ['shared'] }
  const { task } = h.prepare([step])
  h.effects.start()
  await h.effects.idle()
  const read = () => h.store.tickets.get(task.ticket_ids[0]!)!
  const before = read(), attempt = before.assignments[0]!
  expect(attempt.native).toMatchObject({ state: 'interrupted', thread_id: 'original', exit_unknown: true })
  const group = h.store.cluster.groups.get(task.id)!
  const check = () => h.engine.taskResumeEligibility(task.id, task.owner)
  expect(check()).toMatchObject({ ok: false, code: 'native_exit_unknown' })
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  expect(check()).toMatchObject({ ok: false, code: phase === 'pending' ? 'native_exit_unknown' : 'exit_released' })
  const next = h.prepare([{ ...step, id: 'other' }])
  await h.effects.idle()
  if (phase === 'pending') expect(next.task.blocked_items?.[0]?.diagnostic?.code).toBe('native_exit_unknown')
  expect(calls).toEqual(phase === 'pending' ? ['first'] : ['first', 'other'])
  expect(read()).toEqual(before)
  expect(h.store.cluster.groups.get(task.id)).toEqual(group)
})

it('requires the precise reservation and a definitively absent PID', () => {
  const { pidOwner, store, owner, released, event } = fixture()
  pidOwner(123)
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => true)
  expect(released(0)).toBe(false)
  expect(probe).toHaveBeenCalledWith(123, 0)
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }) })
  expect(released(0)).toBe(false)
  probe.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  expect(released(0)).toBe(true)
  store.set(owner, { token: 'other', pid: 123 })
  expect(released(0)).toBe(false)
  pidOwner(123)
  event('native.session.turn', 'retry', after)
  expect(released(0)).toBe(false)
})

it.each(['普通文件.md', '进程清理超时.md', '无法确认退出.md', '原生进程退出未确认.md'])('does not derive a native lease from a missing output called %s', async name => {
  const h = deliveryHost({ async run() {
    return { output: { state: 'ready', summary: '遗漏输出' }, thread_id: 'one', turn_id: 'turn' }
  } })
  close.push(() => h.close())
  const { task } = h.prepare([{ id: 'write', title: '写入', role: 'executor', acceptance: '检查', depends_on: [], output_files: [name], write_paths: [name] }])
  h.effects.start(); await h.effects.idle()
  const native = h.store.tickets.get(task.ticket_ids[0]!)!.assignments[0]!.native!
  expect(native.diagnostic?.code).toBe('handoff_incomplete')
  expect(native.exit_unknown).toBeUndefined()
  expect(h.store.keys(exitHoldKey)).toHaveLength(0)
})

it.each(['dead', 'alive', 'rollback'])('settles only verified project holds inside the purge transaction: %s', scenario => {
  const { store, hold, pidOwner } = fixture()
  store.cluster.projects.add({ id: 'delivery-project', name: 'isolated', owner: deliveryIdentity().actor, created_at: before })
  const projects = new TaskProjects(store), key = exitHoldKey + 'retry'
  pidOwner(process.pid)
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => true)
  const gone = () => { throw Object.assign(new Error(), { code: 'ESRCH' }) }
  if (scenario !== 'alive') probe.mockImplementation(gone)
  store.set(key, hold)
  projects.remove('delivery-project', { expected_version: 1 }, deliveryIdentity())
  expect(store.get(key)).toEqual(hold)
  if (scenario === 'rollback') store.db.exec("CREATE TRIGGER abort_delete BEFORE DELETE ON ticket BEGIN SELECT RAISE(ABORT, 'interrupt'); END")
  const purge = () => projects.purge('delivery-project', { expected_version: 2, confirm_name: 'isolated' }, deliveryIdentity())
  if (scenario === 'rollback') {
    expect(purge).toThrow('interrupt')
    expect(store.get(key)).toEqual(hold)
    expect(store.tickets.get('t')).toBeDefined()
    return
  }
  purge()
  expect(store.tickets.get('t')).toBeUndefined()
  if (scenario === 'dead') expect(store.get(key)).toBeUndefined()
  else {
    const check = () => retiredExitHold(store, store.get<ExitHold>(key)!, 'retry', 'new', () => false, () => false, 0)
    expect(check()).toBe(false)
    probe.mockImplementation(gone)
    expect(check()).toBe(true)
  }
})

it.each(['alive', 'dead', 'legacy'])('rechecks only conflicting paths in a rebuilt project after purge and database reopen (%s)', async scenario => {
  const h = deliveryHost({ async run() { throw Error('No calls permitted') } })
  close.push(() => h.close())
  const { hold, pidOwner } = fixture(h.store)
  hold.paths = [projectFileScope(h.directory, 'web')]
  const projects = new TaskProjects(h.store), key = exitHoldKey + 'retry'
  pidOwner(process.pid)
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => true)
  const gone = () => { throw Object.assign(new Error(), { code: 'ESRCH' }) }
  if (scenario === 'dead') probe.mockImplementation(gone)
  if (scenario !== 'legacy') h.store.set(key, hold)
  const project = h.store.cluster.projects.get('delivery-project')!
  projects.remove(project.id, { expected_version: 1 }, deliveryIdentity())
  projects.purge(project.id, { expected_version: 2, confirm_name: project.name }, deliveryIdentity())
  if (scenario === 'legacy') h.store.set(key, hold)
  h.store.cluster.projects.add(project)
  const { task } = h.prepare([
    { id: 'web', role: 'executor', title: '编辑', acceptance: '检查文件', depends_on: [], write_paths: ['web/src'] },
    { id: 'independent', role: 'executor', title: '编辑', acceptance: '检查文件', depends_on: [], write_paths: ['other'] },
  ], undefined, ['native'], 2)
  expect(task.blocked_items?.map(b => b.diagnostic?.code) ?? []).toEqual(scenario === 'dead' ? [] : ['native_exit_unknown'])
  if (scenario === 'legacy') expect(JSON.stringify(task.blocked_items)).toContain('删除前的备份')
  const db = new Store(h.filename), pool = enableRuntimePool(db)
  close.unshift(async () => { await pool.close(); db.close() })
  if (scenario === 'dead') expect(db.get(key)).toBeUndefined()
  else {
    const check = () => retiredExitHold(db, db.get<ExitHold>(key)!, 'retry', task.id, () => false, () => false, 0)
    expect(check()).toBe(false)
    probe.mockImplementation(gone)
    expect(check()).toBe(scenario === 'alive')
  }
})

it('rechecks an existing preflight on manual resume only, and schedules once through the original grant', async () => {
  const h = deliveryHost({ async run() { throw Error('No calls permitted') } })
  close.push(() => h.close())
  const { hold, pidOwner } = fixture(h.store)
  pidOwner(process.pid)
  hold.paths = [projectFileScope(h.directory, 'web')]
  hold.resources = ['device:emulator']
  h.store.set(exitHoldKey + 'retry', hold)
  const check = vi.spyOn(process, 'kill').mockImplementation(() => true)
  const { task } = h.prepare([
    { id: 'ui', role: 'executor', title: '编辑', acceptance: '检查文件', depends_on: [], write_paths: ['web/src'] },
    { id: 'app', role: 'executor', title: '构建', acceptance: '检查构建', depends_on: [], write_paths: [], exclusive_resources: ['device:emulator'] },
    { id: 'out', role: 'executor', title: '汇总', acceptance: '检查结果', depends_on: ['ui','app'], write_paths: [] },
  ], undefined, ['native'], 2)
  const read = () => h.engine.taskGroup(task.id, task.owner)
  const eligibility = () => h.engine.taskResumeEligibility(task.id, task.owner)
  expect(task.stage).toBe('waiting_input')
  expect(task.blocked_items?.map(i => i.diagnostic?.code)).toEqual(['native_exit_unknown', 'native_exit_unknown'])
  expect(eligibility()).toMatchObject({ ok: false, code: 'native_exit_unknown' })
  check.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
  expect(eligibility()).toEqual({ ok: true })
  expect(read().work_items.map(i => i.attempts)).toEqual([0, 0, 0])
  const input = { expected_version: task.version }, key = deliveryIdentity()
  h.store.set('native-peer-pending:retry', { question_id: 'new' })
  expect(() => h.engine.resumeTaskExecution(task.id, input, deliveryIdentity())).toThrow(/仍保留/)
  expect(read().task.version).toBe(task.version)
  h.store.delete('native-peer-pending:retry')
  for (let i = 0; i < 2; i++) h.engine.resumeTaskExecution(task.id, input, key)
  expect(read().work_items.map(i => i.attempts)).toEqual([1, 1, 0])
  expect(read().task.grant_id).toBe(task.grant_id)
  expect(h.store.get(exitHoldKey + 'retry')).toEqual(hold)
})
