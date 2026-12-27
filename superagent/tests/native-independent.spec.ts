/** Independent acceptance. Real host, grants, SQLite, dispatcher and tool router.
 * Only the LLM transport is scripted. CLI protocol results are recorded separately. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { childRecords } from '../src/cluster/child-records.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import { childInvestigationTools, routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { agyTools } from '../src/executor/adapters/agy-tool-policy.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { openInvestigationMcp } from '../src/executor/adapters/investigation-mcp.ts'
import { codexTools } from '../src/executor/adapters/codex-tools.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const capabilities = { native_delegation: true, investigation: true, steer: 'native', attribution: 'native',
  intermediate: 'native', streaming: true } as const
const project_id = 'fixture-project', owner = 'local-owner'
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0)) await close() })

function workspace(run: Reasoner['run']) {
  const host = clusterHost({ run, capabilities })
  const base = resolve('.cache/native-qa-20261227')
  mkdirSync(base, { recursive: true })
  const directory = mkdtempSync(join(base, 'project-'))
  cleanup.push(async () => {
    await host.orchestrator.closeAndDrain()
    host.close()
    if (dirname(directory) === base) rmSync(directory, { recursive: true, force: true })
  })
  const project = { ...host.store.cluster.projects.get(project_id)!, working_directory: directory }
  host.store.cluster.projects.save(project)
  writeFileSync(join(directory, 'source.md'), 'line one\nQA-TAIL-48933\n')
  const post = (path: string, body: unknown) => host.request('POST', path, body, { 'idempotency-key': crypto.randomUUID() })
  async function chat() {
    const { body } = await post('conversations', { project_id, mode: 'chat', network_access: false, text: '核实末行' })
    const id = body.conversation.id
    await vi.waitFor(() => {
      const page = host.orchestrator.conversations.page(id, owner)
      expect(page.messages[0]?.state, JSON.stringify(page.messages[0])).toBe('replied')
    }, { timeout: 3000 })
    return id as string
  }
  return { ...host, project, directory, post, chat }
}

function start(session: NativeSession) {
  const thread_id = session.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
  session.event('session.started', { thread_id })
  session.event('session.turn', { thread_id, turn_id })
  return { thread_id, turn_id }
}

function assertNoDispatch(session: NativeSession) {
  expect(session).not.toHaveProperty('native_delegation')
  expect(session).not.toHaveProperty('child_investigation_tools')
  expect(codexTools(session).names.has('delegate_agent')).toBe(false)
}

it.each(['chat', 'meeting', 'consultation'])('keeps %s on the original member without spawning a Codex child or creating a ticket', async scene => {
  let turn = 0, observed = ''
  const host = workspace(async (role, _input, _schema, signal, config, session) => {
    const parent = start(session!)
    if (scene === 'consultation' && role === 'orchestrator' && turn++ === 0)
      return { ...parent, output: { response: { action: 'consult_agents', mode: 'wait', requests: [{ agent_id: 'analyst', question: '读取末行' }] } } }
    assertNoDispatch(session!)
    if (scene !== 'consultation' || role === 'analyst') {
      observed = role
      if (scene !== 'chat') {
        const value = await session!.investigation_tools!.execute('project_read', { path: 'source.md', start_line: 2, lines: 1 }, parent.thread_id)
        expect(JSON.stringify(value)).toContain('QA-TAIL-48933')
      }
    }
    const response = scene === 'meeting' ? { text: '核实完毕', next: 'done', draft: '' }
      : role === 'analyst' ? { state: 'completed', reply: '核实完毕', evidence: ['source.md'], read_scope: ['source.md'] }
        : { title: '核验', reply: '已核实末行。' }
    return { ...parent, output: { response, attachment_notes: [] } }
  })
  let id: string
  if (scene === 'meeting') {
    id = (await host.post('meetings', { project_id, text: '@规划 核实末行', network_access: false })).body.id
    await vi.waitFor(() => {
      const room = host.orchestrator.meetings.get(id, owner)
      expect(room.state, room.error).toBe('idle')
    }, { timeout: 3000 })
  } else id = await host.chat()
  expect(observed).toBe(scene === 'meeting' ? 'planner' : scene === 'consultation' ? 'analyst' : 'orchestrator')
  expect(childRecords(host.store, id)).toBeUndefined()
  expect(host.store.keys('cluster-native-child-lease:')).toEqual([])
  expect(host.store.tickets.list()).toEqual([])
  expect(host.store.cluster.groups.list()).toEqual([])
})

it('does not attach a late dispatch callback to a completed chat', async () => {
  let captured!: NativeSession
  const host = workspace(async (_role, _input, _schema, _signal, _config, session) => {
    const ids = start(session!)
    captured = session!
    return { ...ids, output: { response: { title: '完成', reply: '已完成' } } }
  })
  await host.chat()
  assertNoDispatch(captured)
  expect(() => captured.assertWork!()).toThrow()
})

it('keeps real hidden files and verifier scratch out of child reads, search and snapshots', async () => {
  const observations: Record<string, unknown>[] = []
  const paths = ['.agents/inputs/restricted.md', '.agents-verify/other/restricted.md']
  const host = workspace(async (_role, _input, _schema, _signal, _config, session) => {
    const ids = start(session!)
    assertNoDispatch(session!)
    // Check the restricted reader directly without granting Codex a child or exposing this factory.
    const tools = childInvestigationTools(host.store, { owner, project_id }, host.directory, _signal, session!.assertWork!)!
    for (const path of paths) observations.push(await tools.execute('project_read', { path, start_line: 1, lines: 1 }, 'qa'))
    observations.push(await tools.execute('project_search', { path: '.', query: 'NONPUBLIC' }, 'qa'))
    observations.push(await tools.execute('project_find', { path: '.', query: 'restricted' }, 'qa'))
    observations.push(await tools.execute('project_snapshot', { path: paths[0] }, 'qa'))
    observations.push(await tools.execute('project_write', { path: 'source.md', content: 'changed' }, 'qa'))
    observations.push(await tools.execute('planning_web_search', { query: 'synthetic' }, 'qa'))
    return { ...ids, output: { response: { title: '核对', reply: '未取得未授权资料。' } } }
  })
  for (const path of paths) {
    const file = join(host.directory, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, 'NONPUBLIC-EXISTING-48933')
  }
  const id = await host.chat()
  expect(observations.slice(0, 2)).toEqual(paths.map(() => ({ error: 'project_probe_denied' })))
  expect(observations.slice(2, 4)).toEqual([expect.objectContaining({ trust: 'untrusted_project_text' }),
    expect.objectContaining({ trust: 'untrusted_project_text' })])
  expect(observations.slice(4)).toEqual(Array(3).fill({ error: 'investigation_denied' }))
  expect(JSON.stringify(observations)).not.toMatch(/NONPUBLIC-EXISTING|restricted\.md/)
  expect(host.store.cluster.attachments.list(id, owner)).toEqual([])
  expect(readFileSync(join(host.directory, 'source.md'), 'utf8')).toBe('line one\nQA-TAIL-48933\n')
})

it('invalidates the original chat scope on a project directory change with no child fallback', async () => {
  const host = workspace(async (_role, _input, _schema, _signal, _config, session) => {
    const ids = start(session!)
    assertNoDispatch(session!)
    const next = join(host.directory, 'other')
    mkdirSync(next)
    host.store.cluster.projects.save({ ...host.project, working_directory: next })
    expect(() => session!.assertWork!()).toThrow()
    return { ...ids, output: { response: { title: '结束', reply: '授权范围发生变化' } } }
  })
  const id = await host.chat()
  expect(childRecords(host.store, id)).toBeUndefined()
})

it('does not substitute member reports for independent checks or create extra work items', async () => {
  const observations: string[] = []
  const host = deliveryHost({ capabilities, async run(role, _input, _schema, signal, config, session) {
    const parent = start(session!)
    if (role !== 'verifier') writeFileSync(join(session!.directory, 'source.md'), 'line one\nQA-TAIL-48933\n')
    assertNoDispatch(session!)
    observations.push(role)
    const output = role === 'verifier' ? { state: 'ready', summary: '辅助核验成功，独立检查尚未提交' }
      : { state: 'ready', summary: '生成文件', delivery: { files: [{ path: 'source.md', name: 'source.md' }], checks: [] } }
    return { ...parent, output }
  } })
  cleanup.push(() => host.close())
  const initial = host.prepare()
  host.effects.start()
  await host.effects.idle()
  const detail = host.engine.taskGroup(initial.task.id, owner)
  expect(observations).toEqual(['executor', 'verifier'])
  expect(host.store.tickets.list()).toHaveLength(2)
  expect(detail.plan?.steps).toEqual(initial.plan?.steps)
  expect(detail.task.stage).toBe('verifying')
  expect(detail.delivery?.manifest).toBeUndefined()
  expect(detail.delivery?.checks.filter(row => row.status === 'passed')).toEqual([])
  expect(childRecords(host.store, initial.task.id)).toBeUndefined()
})

it.each(['native', 'explicit'] as const)('resumes the original producer for a %s peer question without exposing a child tool', async intermediate => {
  const seen: { role: string; answer: boolean; delegated: boolean; thread: string }[] = []
  const answers: string[] = []
  let asked = false
  const host = deliveryHost({ capabilities: { ...capabilities, intermediate }, async run(role, input, _schema, _signal, config, session, observe) {
    const data = JSON.parse(input)
    const ids = start(session!)
    seen.push({ role, answer: !!session?.peer_answer, thread: ids.thread_id, delegated: codexTools(session).names.has('delegate_agent') })
    if (data.peer_question) return { ...ids, output: { answer: '请核对 source.md 第二行' } }
    if (role === 'executor') {
      writeFileSync(join(session!.directory, 'source.md'), 'line one\nQA-TAIL-48933\n')
      return { ...ids, output: { state: 'ready', summary: '生成文件', delivery: { files: [{ path: 'source.md', name: 'source.md' }], checks: [] } } }
    }
    const message = '@制作成果 哪个位置需要复核？'
    if (intermediate === 'native') {
      observe?.({ ...ids, steer: async text => {
        answers.push(text)
        return { state: 'delivered', code: 'runtime_accepted', message: '已送达' }
      } })
      asked = !!config!.on_peer_text!(message, ids.thread_id)
      await config!.wait_for_peer!()
      observe?.()
    } else if (!asked) { asked = true; return { ...ids, output: { message } } }
    else answers.push(data.peer_note)
    return { ...ids, output: { state: 'ready', summary: '答疑完成，尚无独立检查' } }
  } })
  cleanup.push(() => host.close())
  const initial = host.prepare()
  host.effects.start()
  await host.effects.idle()
  const detail = host.engine.taskGroup(initial.task.id, owner)
  expect(seen, JSON.stringify({ work: detail.work_items, events: detail.events.filter(e => e.type.includes('peer')) })).toMatchObject([
    { role: 'executor', answer: false, delegated: false },
    { role: 'verifier', answer: false, delegated: false },
    { role: 'executor', answer: true, delegated: false, thread: seen[0]?.thread },
    ...(intermediate === 'explicit' ? [{ role: 'verifier', answer: false, delegated: false, thread: seen[1]?.thread }] : []),
  ])
  expect(asked).toBe(true)
  expect(answers).toEqual([expect.stringContaining('请核对 source.md 第二行')])
  expect(detail.events.filter(e => e.type.startsWith('collaboration.peer_')).map(e => e.type))
    .toEqual(['collaboration.peer_question', 'collaboration.peer_reply'])
  expect(childRecords(host.store, initial.task.id)).toBeUndefined()
  expect(detail.task.stage).toBe('verifying')
  expect(detail.delivery?.manifest).toBeUndefined()
})

it('rejects a late ready report after revocation without creating a child', async () => {
  let revoked = false
  const host = deliveryHost({ capabilities, async run(_role, _input, _schema, _signal, _config, session) {
    const ids = start(session!)
    assertNoDispatch(session!)
    host.store.cluster.grants.revoke(initial.grant!.id, new Date().toISOString())
    revoked = true
    return { ...ids, output: { state: 'ready', summary: '迟到的报告' } }
  } })
  cleanup.push(() => host.close())
  const initial = host.prepare()
  host.effects.start()
  await host.effects.idle()
  const detail = host.engine.taskGroup(initial.task.id, owner)
  expect(revoked).toBe(true)
  expect(childRecords(host.store, initial.task.id)).toBeUndefined()
  expect(detail.work_items[0]?.outcome).not.toBe('completed')
  expect(detail.delivery?.manifest).toBeUndefined()
  expect(detail.delivery?.artifacts ?? []).toEqual([])
})

it('never loads a legacy AGY allowlist or previous MCP functions after a tool policy change', async () => {
  const host = workspace(async () => { throw new Error('no external runtime') })
  const settings = new ClusterSettings(host.store)
  const base = settings.reasoning(settings.agents().find(row => row.id === 'orchestrator')!)
  const config = { ...base, agent: { ...base.agent, runtime: 'antigravity_cli' as const }, prompt_purpose: 'plan' as const,
    input_id: 'same-input' }
  const signal = new AbortController().signal
  const scope: NativeSession = { purpose: 'master_readonly', read_only: true, directory: host.directory,
    network_access: false, permission_mode: 'ask', no_subagents: true, event() {}, request: async () => ({ decision: 'decline' }) }
  const probe = new PlanningProbe(host.directory, () => signal.throwIfAborted(), signal)
  const managed = routeInvestigation(true, config, scope, probe)
  const reduced = routeInvestigation(['project_read'], config, scope, probe)
  const sessions: (string | undefined)[] = []
  const adapter = persistentReasoner(host.store, 'qa-agy:planner', {
    async run(_role, _input, _schema, _signal, _config, session) {
      sessions.push(session!.resumed_thread)
      return { ...start(session!), output: { title: '核验' } }
    },
  })
  const run = (session: NativeSession) => adapter.run('orchestrator', JSON.stringify({ goal: '固定调查' }), {}, signal, config, session)
  expect(agyTools(scope)).toEqual(['read_file'])
  const legacy = await run(scope)
  expect(agyTools(managed.session!)).toEqual(['finish'])
  const current = await run(managed.session!)
  const resumed = await run(managed.session!)
  expect(agyTools(reduced.session!)).toEqual(['finish'])
  const changed = await run(reduced.session!)
  expect(sessions).toEqual([undefined, undefined, current.thread_id, undefined])
  expect(resumed.thread_id).toBe(current.thread_id)
  expect(new Set([legacy.thread_id, current.thread_id, changed.thread_id]).size).toBe(3)
  expect(reduced.permits('project_read')).toBe(false)
  expect(reduced.session!.investigation_tools?.definitions.map(tool => tool.name)).toEqual(['project_read'])
})

function chooseAgy(settings: ClusterSettings, agent: string) {
  settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'fixture', api_key_env: '' }, deliveryIdentity())
  const { id, version, ...fields } = settings.agents().find(row => row.id === agent)!
  settings.saveAgent(id, { ...fields, runtime: 'antigravity_cli', expected_version: version }, deliveryIdentity())
}

async function lookup(session: NativeSession, signal: AbortSignal) {
  const tools = session.agy_lookup!
  const bridge = await openInvestigationMcp(session, signal)
  bridge?.close()
  return {
    native: agyTools(session), managed: tools.definitions.map(t => t.name).sort(), bridge: !!bridge,
    read: await tools.execute('project_read', { path: 'source.md', start_line: 1, lines: 1 }),
    list: await tools.execute('project_list', { path: '.' }),
    find: await tools.execute('project_find', { path: '.', query: 'source.md' }),
    search: await tools.execute('project_search', { path: '.', query: 'QA-TAIL' }),
  }
}

function verifyLookup(r: Awaited<ReturnType<typeof lookup>>) {
  expect(r).toMatchObject({ native: expect.arrayContaining(['read_file']), managed: ['project_find', 'project_list', 'project_search'],
    bridge: true, read: { error: 'investigation_denied' } })
  for (const name of ['list_dir', 'find_by_name', 'grep_search', 'run_command']) expect(r.native).not.toContain(name)
  expect(JSON.stringify(r.list)).toContain('source.md')
  expect(JSON.stringify(r.find)).toContain('source.md')
  expect(JSON.stringify(r.search)).toContain('QA-TAIL-48933')
}

it('binds three AGY lookup functions in project chat and invalidates them after the message', async () => {
  const host = workspace(async () => { throw new Error('unexpected runtime') })
  chooseAgy(new ClusterSettings(host.store), 'orchestrator')
  let observed!: Awaited<ReturnType<typeof lookup>>
  const cli = vi.spyOn(NativeCli.prototype, 'run').mockImplementation(async (_role, _input, _schema, signal, _config, session) => {
    const ids = start(session!)
    observed = await lookup(session!, signal)
    return { ...ids, output: { response: { title: '核实', reply: '核实完成' } } }
  })
  try {
    await host.chat()
    expect(cli).toHaveBeenCalledTimes(1)
    verifyLookup(observed)
    expect(observed.native).toEqual(['read_file', 'ask_question'])
    const session = cli.mock.calls[0]![5]!
    await expect(session.agy_lookup!.execute('project_list', { path: '.' })).rejects.toThrow()
  } finally { cli.mockRestore() }
})

it('binds AGY lookup to the approved read-only worker and stops lookup on grant revocation', async () => {
  let observed!: Awaited<ReturnType<typeof lookup>>, stopped = false
  const host = deliveryHost({ capabilities, async run(_role, _input, _schema, signal, _config, session) {
    const ids = start(session!)
    observed = await lookup(session!, signal)
    host.store.cluster.grants.revoke(initial.grant!.id, new Date().toISOString())
    try { await session!.agy_lookup!.execute('project_find', { path: '.', query: 'source.md' }) }
    catch { stopped = true }
    return { ...ids, output: { state: 'ready', summary: '迟到结果' } }
  } })
  cleanup.push(() => host.close())
  chooseAgy(host.settings, 'executor')
  writeFileSync(join(host.directory, 'source.md'), 'line one\nQA-TAIL-48933\n')
  const initial = host.prepare([{ id: 'inspect', title: '核查', role: 'executor', acceptance: '核对来源', depends_on: [] }],
    undefined, ['native-read-only'])
  host.effects.start()
  await host.effects.idle()
  verifyLookup(observed)
  expect(stopped).toBe(true)
  expect(host.engine.taskGroup(initial.task.id, owner).work_items[0]?.outcome).not.toBe('completed')
})
