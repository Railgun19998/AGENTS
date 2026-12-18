import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'

let host: ReturnType<typeof clusterHost>
const tempDirs: string[] = []
afterEach(async () => {
  await host?.orchestrator.closeAndDrain()
  host?.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const owner = 'local-owner'
const project_id = 'fixture-project'
const post = (path: string, body: unknown, key: string = crypto.randomUUID()) =>
  host.request('POST', path, body, { 'idempotency-key': key })
const reply = (output: unknown, thread_id = 'thread-default') =>
  ({ thread_id, turn_id: crypto.randomUUID(), output })

function makeProjectDir(files: Record<string, string>) {
  const base = resolve('.cache/test-meeting-projects')
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, 'proj-'))
  tempDirs.push(dir)
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content, 'utf8')
  const project = host.store.cluster.projects.get(project_id)!
  host.store.cluster.projects.save({ ...project, working_directory: dir })
  return dir
}

it('6, 8, 10, 11) lets master proactively invite planner, both independently probe different project files, auto-returns non-authorizing conclusion, and confirms into formal plan', async () => {
  const probeCalls = { orchestrator: [] as string[], planner: [] as string[] }
  const nativeSessions: Record<string, { read_only?: boolean; no_subagents?: boolean; network_access?: boolean; permission_mode?: string }> = {}

  const run = vi.fn<Reasoner['run']>(async (role, input, _schema, _signal, config, session) => {
    const context = JSON.parse(input)
    if (context.purpose === 'chat') {
      expect(context.collaboration_capabilities?.invite_planner?.available).toBe(true)
      return reply({ response: { action: 'invite_planner', topic: '架构路线取舍：方案A vs 方案B', focus: '核查源码约束和性能瓶颈' } })
    }
    if (context.mode === 'plan' && context.purpose !== 'meeting') {
      return reply({
        title: '确认后的正式计划',
        steps: [{ id: 's1', role: 'executor', agent_id: 'executor', title: '按方案B实施改造', acceptance: '测试通过', depends_on: [], references: [], reuse_artifact_ids: [], input_files: [], output_files: [], write_paths: ['src'] }],
        execution: { runtime: 'agent_profiles', working_directory: context.project.working_directory, tools: ['native'], network_access: true, external_data: '无', max_workers: 2 },
      })
    }
    // Inside meeting room: BOTH planner and orchestrator independently probe DIFFERENT files!
    if (context.purpose === 'meeting') {
      nativeSessions[role] = { read_only: session?.read_only, no_subagents: session?.no_subagents, network_access: session?.network_access, permission_mode: session?.permission_mode }
      const inspected = context.inspection_results ?? []
      if (role === 'planner') {
        expect(config?.agent.model).toBe('planner-independent-model')
        if (inspected.length === 0) {
          probeCalls.planner.push('architecture.md')
          return reply({ response: { action: 'project_read', path: 'architecture.md', start_line: 1, lines: 50 } })
        }
        const readContent = inspected[0].result.content
        expect(readContent).toContain('LIMIT=100ms')
        return reply({
          response: {
            text: `我独立核查了 architecture.md，发现硬约束 LIMIT=100ms，因此反对方案 A，建议采用方案 B。`,
            next: 'peer',
            draft: '建议采用方案 B 以满足 100ms 延迟约束。',
          },
        })
      }
      if (role === 'orchestrator') {
        if (inspected.length === 0) {
          probeCalls.orchestrator.push('benchmark.txt')
          return reply({ response: { action: 'project_read', path: 'benchmark.txt', start_line: 1, lines: 50 } })
        }
        const bench = inspected[0].result.content
        expect(bench).toContain('planB_p99=42ms')
        return reply({
          response: {
            text: `我独立核查了 benchmark.txt（planB_p99=42ms），采纳规划 Agent 的质疑，修正为方案 B。`,
            next: 'ready',
            draft: '最终共识：采用方案 B（实测 P99=42ms < 100ms），分阶段实施并验证。',
          },
        })
      }
    }
    throw new Error('unexpected call: ' + role + ' ' + input.slice(0, 120))
  })

  host = clusterHost({ run })
  makeProjectDir({
    'architecture.md': '# 约束\n延迟上限 LIMIT=100ms\n',
    'benchmark.txt': 'planA_p99=180ms\nplanB_p99=42ms\n',
  })
  const settings = new ClusterSettings(host.store)
  const planner = settings.read().agents.find(a => a.id === 'planner')!
  const { id: pid, version, ...fields } = planner
  settings.saveAgent(pid, { ...fields, model: 'planner-independent-model', expected_version: version }, { actor: owner, idempotency_key: 'set-planner-model' })

  const { body } = await post('conversations', { project_id, text: '这个设计有两种路线，我还没想好', mode: 'chat' })
  const convId = body.conversation.id

  // Wait for master reply with invited_meeting_id
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(convId, owner).messages[0]?.invited_meeting_id).toBeTruthy())
  const meetingId = host.orchestrator.conversations.page(convId, owner).messages[0]!.invited_meeting_id!
  // Zero formal TaskGroup created by the invitation or discussion!
  expect(host.store.cluster.groups.list()).toHaveLength(0)

  // Wait for independent dual-speaker discussion to finish and auto-return conclusion
  await vi.waitFor(() => expect(host.orchestrator.meetings.get(meetingId, owner).state).toBe('ready'))
  const meeting = host.orchestrator.meetings.get(meetingId, owner)
  expect(meeting.initiated_by).toBe('orchestrator')
  expect(meeting.auto_returned).toBe(true)
  // Both speakers independently received readonly native sessions and ran their own probes with real receipts!
  expect(nativeSessions.planner).toEqual({ read_only: true, no_subagents: true, network_access: true, permission_mode: 'ask' })
  expect(nativeSessions.orchestrator).toEqual({ read_only: true, no_subagents: true, network_access: true, permission_mode: 'ask' })
  expect(probeCalls.planner).toEqual(['architecture.md'])
  expect(probeCalls.orchestrator).toEqual(['benchmark.txt'])
  const plannerEntry = meeting.entries.find(e => e.author === 'planner')!
  const masterEntry = meeting.entries.findLast(e => e.author === 'orchestrator')!
  expect(plannerEntry.receipts?.some(r => r.kind === 'probe' && r.tool === 'project_read')).toBe(true)
  expect(masterEntry.receipts?.some(r => r.kind === 'probe' && r.tool === 'project_read')).toBe(true)

  // Auto-returned non-authorizing conclusion note appears in original conversation!
  const convPage = host.orchestrator.conversations.page(convId, owner)
  const note = convPage.messages.find(m => m.meeting_id === meetingId)
  expect(note?.text).toContain('讨论结论（仅供参考）')
  expect(note?.text).toContain('P99=42ms')
  expect(host.store.cluster.groups.list()).toHaveLength(0)

  // User confirms the draft -> enters formal plan generation (awaiting approval, no grant yet).
  const confirm = await post(`meetings/${meetingId}`, { action: 'confirm', expected_version: meeting.version })
  expect(confirm.status).toBe(200)
  expect(confirm.body.state).toBe('transferred')
  await vi.waitFor(() => expect(host.store.cluster.groups.get(confirm.body.task_id)?.stage).toBe('awaiting_plan_approval'))
  expect(host.store.cluster.groups.get(confirm.body.task_id)?.grant_id).toBeUndefined()
})

it('6) reuses an active meeting for the same source/topic and handles unassigned chat invite_planner', async () => {
  const run = vi.fn<Reasoner['run']>(async (_role, input) => {
    const context = JSON.parse(input)
    if (context.purpose === 'chat') {
      return reply({ response: { action: 'invite_planner', topic: '架构取舍' } })
    }
    return reply({ response: { text: '讨论完成', next: 'ready', draft: '方案建议' } })
  })
  host = clusterHost({ run })

  // Unassigned chat -> sets planner_requested without creating meeting or auto-selecting a project.
  const unassigned = await post('conversations', { text: '帮我讨论下架构', mode: 'chat' })
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(unassigned.body.conversation.id, owner).messages[0]?.planner_requested?.topic).toBe('架构取舍'))
  expect(host.orchestrator.meetings.list(project_id, owner)).toHaveLength(0)

  // Project chat -> creates meeting; second identical invite reuses active meeting instead of duplicating.
  const bound = await post('conversations', { project_id, text: '第一轮讨论架构', mode: 'chat' })
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(bound.body.conversation.id, owner).messages[0]?.invited_meeting_id).toBeTruthy())
  const firstMeetingId = host.orchestrator.conversations.page(bound.body.conversation.id, owner).messages[0]!.invited_meeting_id!
  await vi.waitFor(() => expect(host.orchestrator.meetings.get(firstMeetingId, owner).state).toBe('ready'))

  const second = await post(`conversations/${bound.body.conversation.id}/messages`, { text: '再看同一议题' })
  expect(second.status).toBe(200)
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(bound.body.conversation.id, owner).messages.at(-1)?.invited_meeting_id).toBe(firstMeetingId))
  expect(host.orchestrator.meetings.list(project_id, owner)).toHaveLength(1)
})

it('6, 12) lets master invite planner during a formal task without stopping execution and respects offline network_access=false', async () => {
  let plannerNetworkFlag: boolean | undefined
  let plannerHadWebCapability: boolean | undefined
  const run = vi.fn<Reasoner['run']>(async (role, input, _schema, _signal, _config, session) => {
    const context = JSON.parse(input)
    if (context.purpose === 'task_message') {
      expect(context.planner_invite_available).toBe(true)
      return reply({
        reply: '发现设计分歧，已邀请规划 Agent 讨论，现有任务不自动停止。',
        forward: null,
        control: null,
        invite_planner: { topic: '执行中发现重大设计问题', focus: '评估是否修订计划' },
      })
    }
    if (context.purpose === 'meeting') {
      if (role === 'planner') {
        plannerNetworkFlag = session?.network_access
        plannerHadWebCapability = !!context.planning_web_capability
      }
      return reply({ response: { text: `${role} 离线核查完毕`, next: role === 'planner' ? 'peer' : 'ready', draft: '建议调整步骤验收标准。' } })
    }
    if (context.mode === 'plan') {
      return reply({
        title: '正式任务',
        steps: [{ id: 's1', role: 'analyst', agent_id: 'analyst', title: '步骤1', acceptance: '完成', depends_on: [], references: [], reuse_artifact_ids: [], input_files: [], output_files: [], write_paths: [] }],
        execution: { runtime: 'agent_profiles', working_directory: context.project.working_directory, tools: ['native'], network_access: true, external_data: '无', max_workers: 2 },
      })
    }
    return reply({ title: 'ok', reply: 'ok' })
  })

  host = clusterHost({ run })
  makeProjectDir({ 'spec.md': 'offline spec' })
  const created = await post('task-groups', { goal: '实施项目', mode: 'plan', project_id })
  const taskId = created.body.task.id
  await vi.waitFor(() => expect(host.store.cluster.groups.get(taskId)?.stage).toBe('awaiting_plan_approval'))
  // Save offline envelope (network_access: false) on the task!
  const task = host.store.cluster.groups.get(taskId)!
  const dir = host.store.cluster.projects.get(project_id)!.working_directory!
  const envRes = await host.request('PUT', `task-groups/${taskId}/execution`, {
    expected_version: task.version, runtime: 'agent_profiles', working_directory: dir,
    tools: ['native'], external_data: '无', max_workers: 2, network_access: false,
  }, { 'idempotency-key': 'offline-env' })
  expect(envRes.status).toBe(200)

  // Send a message to master on the task -> master invites planner!
  const msgRes = await post(`task-groups/${taskId}/messages`, { text: '这个设计路线是不是有大问题？' })
  expect(msgRes.status).toBe(200)
  await vi.waitFor(() => expect(host.orchestrator.meetings.list(project_id, owner)).toHaveLength(1))
  const meetingId = host.orchestrator.meetings.list(project_id, owner)[0]!.id
  await vi.waitFor(() => expect(host.orchestrator.meetings.get(meetingId, owner).state).toBe('ready'))

  // Task stage was NOT automatically stopped or replanned.
  expect(host.store.cluster.groups.get(taskId)?.stage).toBe('awaiting_plan_approval')
  // Offline task envelope propagated network_access=false to meeting planner (no web capability!).
  expect(plannerNetworkFlag).toBe(false)
  expect(plannerHadWebCapability).toBe(false)
})
