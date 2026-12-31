/** COM-06. Use the prompt to choose the operation, then require a host receipt. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { RUNTIME_IDS, type RuntimeId } from '../src/cluster/model.ts'
import { RuntimeSecrets } from '../src/cluster/runtime-secrets.ts'
import { inspectionReasoner } from '../src/cluster/master-readonly.ts'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { PlanningWeb } from '../src/cluster/planning-web.ts'
import { routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { attachmentReasoner } from '../src/cluster/attachment-context.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const caps = { text: true, host_tools: true, steer: 'native', intermediate: 'native', attribution: 'native', streaming: true } as const
const visible = (runtime: RuntimeId, name: string) => runtime === 'claude_cli' ? 'mcp__agents_read__' + name : name
const actor = 'local-owner', project_id = 'fixture-project'
const identity = () => ({ actor, idempotency_key: crypto.randomUUID() })
let directory: string, h: ReturnType<typeof clusterHost>
beforeEach(() => {
  vi.spyOn(RuntimeSecrets.prototype, 'read').mockReturnValue(undefined)
  vi.stubEnv('CLUSTER_HOST_TOOLS', '1')
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '[]')
  vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '1')
  directory = mkdtempSync(join(tmpdir(), 'naming-'))
  h = clusterHost()
  h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, working_directory: directory })
})
afterEach(async () => {
  await h.orchestrator.closeAndDrain()
  h.close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(directory, { recursive: true, force: true })
})

function configFor(runtime: RuntimeId, planner = true) {
  const settings = new ClusterSettings(h.store), cfg = settings.read()
  const agent = cfg.agents.find(a => a.id === 'orchestrator')!
  agent.runtime = runtime
  cfg.agents.find(a => a.id === 'planner')!.enabled = planner
  cfg.runtimes[runtime] = { version: 1, path: '', model: 'fixture', api_key_env: '' }
  h.store.set('cluster-configuration', cfg)
  return settings.reasoning(agent)
}

async function invite(runtime: RuntimeId, mode: 'native' | 'legacy' | 'wrong' | 'disabled') {
  configFor(runtime, mode !== 'disabled')
  const native = mode !== 'legacy'
  vi.stubEnv('CLUSTER_HOST_TOOLS', native ? '1' : '0')
  const args = { topic: '共同核对测量值', focus: '仅讨论，不执行。' }
  const observed: Array<{ prompt: string; registered: string[]; available: string[]; controls: string[]
    allowed: boolean; receipt?: Record<string, unknown> }> = []
  const adapter: Reasoner = { capabilities: caps, async run(_role, input, _schema, _signal, _cfg, session) {
    const ctx = JSON.parse(input)
    if (ctx.purpose !== 'task_message') throw new Error('The fixture only models task messages.')
    const prompt = ctx.instruction.match(/可通过 (\w+) 邀请规划/)?.[1]
    const host = session?.host_tools
    const registered = host?.definitions.map(t => visible(runtime, t.name)) ?? []
    // Simulate the exact mapping made by the runtime. A bad short name gets no second attempt.
    const requested = mode === 'wrong' ? 'invite_planner' : prompt
    const selected = host?.definitions.find(t => visible(runtime, t.name) === requested)
    const receipt = host && requested ? await host.execute(selected?.name ?? requested, args, 'invite', 'task-invite') : undefined
    observed.push({ prompt, registered, receipt, available: ctx.available_tools, controls: ctx.available_controls,
      allowed: ctx.planner_invite_available })
    return { thread_id: 'task-invite', turn_id: 'one', output: native ? '已查阅回执。' : { reply: '提出讨论。', forward: null, [prompt]: args } }
  } }
  vi.spyOn(h.orchestrator as unknown as { reasonerFor(): Reasoner }, 'reasonerFor').mockReturnValue(adapter)
  const { task } = h.engine.submitTaskGoal({ project_id, mode: 'plan', goal: '核对 0 与空值', network_access: false }, identity())
  const post = () => h.request('POST', 'task-groups/' + task.id + '/messages', { text: '请邀请规划员讨论，不执行。' },
    { 'idempotency-key': 'invite' })
  const first = await post()
  const state = () => h.store.cluster.events.recent(task.id).filter(e => e.data.id === first.body.id && e.type.startsWith('conversation.')).at(-1)?.data
  await vi.waitFor(() => expect(state()?.state).toBe('replied'), { timeout: 5000 })
  expect((await post()).body.id).toBe(first.body.id)
  expect(observed).toHaveLength(1)
  const call = observed[0]!
  expect(call.allowed).toBe(mode !== 'disabled')
  if (native) {
    expect(call.available).toEqual(call.registered)
    for (const control of call.controls) expect(call.registered).toContain(control)
    if (mode === 'disabled') {
      expect(call.prompt).toBeUndefined()
      expect(call.registered.some(name => name.endsWith('_invite_planner'))).toBe(false)
    } else {
      expect(call.prompt).toBe(visible(runtime, 'agents_invite_planner'))
      expect(call.registered).toContain(call.prompt)
      expect(call.receipt).toMatchObject(mode === 'wrong' ? { state: 'failed', code: 'not_available' }
        : { state: 'accepted', meeting_id: state()?.invited_meeting_id })
    }
  } else {
    expect(call.registered).toHaveLength(0)
    expect(call.prompt).toBe('invite_planner')
  }
  expect(!!state()?.invited_meeting_id).toBe(mode === 'native' || mode === 'legacy')
  expect(h.store.cluster.groups.list()).toHaveLength(1)
  expect(h.store.cluster.groups.get(task.id)?.grant_id).toBeUndefined()
  expect(h.store.cluster.approvals.list(task.id)).toHaveLength(0)
  expect(h.store.tickets.list()).toHaveLength(0)
}

it.each(RUNTIME_IDS)('invites a planner once by the advertised task tool on %s', runtime => invite(runtime, 'native'), 10000)
it.each(['legacy', 'wrong', 'disabled'] as const)('keeps the invitation bound to the current task contract (%s)',
  mode => invite('codex_app_server', mode), 10000)

it.each(RUNTIME_IDS)('uses registered investigation names for planning and meeting tools on %s', async runtime => {
  const config = configFor(runtime), { signal } = new AbortController()
  const session: NativeSession = { directory, purpose: 'master_readonly', read_only: true, network_access: true,
    permission_mode: 'ask', no_subagents: true, assertWork() {}, event() {}, request: async () => ({ decision: 'decline' }) }
  const probe = new PlanningProbe(directory, () => {}, signal, [], file => h.store.cluster.attachments.importProject(file, 'scope', actor))
  const web = new PlanningWeb(() => {}, signal, [], async () => { throw new Error('No network in the fixture.') })
  const route = routeInvestigation(true, { ...config, prompt_purpose: 'plan' }, session, probe, web)
  const planning = route.session!.investigation_tools!.definitions.map(t => visible(runtime, t.name))
  expect(route.capabilities.investigation_capability?.functions).toEqual(planning)
  expect(planning).toContain(visible(runtime, 'project_snapshot'))
  expect(planning).toContain(visible(runtime, 'planning_web_search'))

  const check = vi.fn().mockResolvedValue({ checked: true })
  writeFileSync(join(directory, 'fixture.txt'), 'fixture')
  const adapter: Reasoner = { capabilities: caps, async run(_role, input, _schema, _signal, cfg, native) {
    const payload = JSON.parse(input)
    const host = native!.host_tools!
    const names = host.definitions.map(t => visible(runtime, t.name))
    expect(payload.available_tools).toEqual(names)
    expect(payload.meeting_test.tool_name).toBe(visible(runtime, 'agents_meeting_test'))
    expect(payload.planning_web_capability.actions).toEqual([visible(runtime, 'agents_planning_web_search')])
    expect(payload.project_probe_capability.actions).toEqual([visible(runtime, 'agents_project_snapshot')])
    const protocol = cfg!.context_protocol!
    expect(protocol).not.toMatch(/\b(?:meeting_test|read_attachments|list_attachments|continue_attachments|planning_web_search)\b/)
    const run = (name: string, args: unknown) => {
      const item = host.definitions.find(t => visible(runtime, t.name) === name)!
      expect(item.name).toBeTruthy()
      return host.execute(item.name, args, item.name, 'meeting')
    }
    expect(await run(payload.meeting_test.tool_name, { command: 'fixture', description: '演示' })).toMatchObject({ state: 'completed' })
    const snapshot = await run(payload.project_probe_capability.actions[0], { path: 'fixture.txt' })
    const next = (snapshot.receipt as any).result.next_action
    expect(next.tool_name).toBe(visible(runtime, 'agents_read_attachments'))
    expect(protocol).toContain(next.tool_name)
    const list = protocol.match(/(\w+) 分页/)![1]!
    expect(await run(list, { offset: 0 })).toMatchObject({ state: 'completed', total: 1 })
    return { thread_id: 'meeting', turn_id: 'one', output: '完成核对。' }
  } }
  const files = attachmentReasoner(h.store, 'scope', actor, 'turn', persistentReasoner(h.store, 'scope:meeting', adapter), probe)
  const inspect = inspectionReasoner(files, probe, web, undefined, { check })
  await inspect.run('orchestrator', JSON.stringify({ purpose: 'meeting', meeting_test: { available: true } }),
    { type: 'string' }, signal, { ...config, output_mode: 'text', prompt_purpose: 'meeting' }, session)
  expect(check).toHaveBeenCalledOnce()
})
