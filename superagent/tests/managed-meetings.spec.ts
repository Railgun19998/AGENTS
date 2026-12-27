import { textFileApi } from './fixtures/file-api.ts'
import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { reviewPlan } from './fixtures/meeting-plan.ts'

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
    if (context.purpose === 'meeting_plan') {
      return reply({
        goal: '按方案 B 实施改造', constraints: ['延迟上限 100ms'], deliverables: ['通过测试的方案 B'], approach: '按基准改造并复测',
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

  textFileApi(host.store, { run }, ['planner', 'orchestrator'])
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
  expect(note?.text).toContain('planB_p99=42ms')
  expect(note?.text).not.toContain(meeting.draft!)
  expect(meeting.draft).toContain('P99=42ms')
  expect(host.store.cluster.groups.list()).toHaveLength(0)

  const reviewed = await reviewPlan(host, meeting)
  expect(host.store.cluster.groups.list()).toHaveLength(0)
  const confirm = await post(`meetings/${meetingId}`, reviewed)
  expect(confirm.status).toBe(200)
  expect(confirm.body.state).toBe('transferred')
  expect(host.store.cluster.groups.get(confirm.body.task_id)?.stage).toBe('waiting_input')
  expect(host.store.cluster.groups.get(confirm.body.task_id)?.grant_id).toBeDefined()
  expect(run.mock.calls.filter(call => JSON.parse(call[1]).mode === 'plan')).toHaveLength(0)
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
  await vi.waitFor(() => expect(host.orchestrator.meetings.get(firstMeetingId, owner)).toMatchObject({ state: 'ready', budget: 10, remaining: 9 }))

  const second = await post(`conversations/${bound.body.conversation.id}/messages`, { text: '再看同一议题' })
  expect(second.status).toBe(200)
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(bound.body.conversation.id, owner).messages.at(-1)?.invited_meeting_id).toBe(firstMeetingId))
  expect(host.orchestrator.meetings.list(project_id, owner)).toHaveLength(1)
})

it('does not merge isolated blocker discussions into a regular room in either direction', async () => {
  host = clusterHost({ run: async (_role, input) => reply(JSON.parse(input).purpose === 'chat'
    ? { response: { title: '普通讨论', reply: '已收到。' } } : { text: '仅供参考', next: 'done', draft: '' }) })
  makeProjectDir({ 'design.txt': '供核查的设计说明' })
  const chat = host.orchestrator.conversations
  const { body } = await post('conversations', { project_id, text: '普通讨论', mode: 'chat' })
  const invite = (key: string, isolated = false) => host.orchestrator.meetings.inviteFromMaster({
    topic: '同一主题', project_id, conversation_id: body.conversation.id, isolated, budget: 4, network_access: false,
  }, { actor: owner, idempotency_key: key })
  const regular = invite('regular')
  const separate = invite('isolated', true)
  expect(separate.reused).toBe(false)
  expect(separate.meeting.id).not.toBe(regular.meeting.id)
  expect(separate.meeting.budget).toBe(4)
  expect(separate.meeting.capabilities).toMatchObject({ project_probe: { available: true },
    public_web: { available: false }, meeting_test: { available: false } })
  expect(invite('regular-again').meeting.id).toBe(regular.meeting.id)
  expect(chat.get(body.conversation.id, owner).project_id).toBe(project_id)
})

it('resumes same-topic work for a new focus or attachment, but deduplicates identical invitations', async () => {
  const inputs: string[] = []
  host = clusterHost({ run: async (_role, input) => {
    inputs.push(input)
    return reply({ response: { text: '结论 ' + inputs.length, next: 'done', draft: '' }, attachment_notes: [] })
  } })
  const actor = owner, meetings = host.orchestrator.meetings
  const chat = host.orchestrator.conversations.create({ project_id }, { actor, idempotency_key: 'conversation' }).conversation
  const base = { project_id, conversation_id: chat.id, topic: '产品方案' }
  const invite = (key: string, focus: string, attachment_ids?: string[]) =>
    meetings.inviteFromMaster({ ...base, focus, attachment_ids }, { actor, idempotency_key: key })
  const id = invite('first', '预算').meeting.id
  const wait = () => vi.waitFor(() => expect(meetings.get(id, owner).state).toBe('idle'))
  await wait()
  expect(invite('same', '预算').meeting.state).toBe('idle')
  expect(() => invite('same', '不同内容')).toThrow('请求编号')
  expect(invite('focus', '兼容性').meeting.id).toBe(id)
  await wait()
  expect(inputs).toHaveLength(2)
  expect(inputs[1]).toContain('兼容性')
  const upload = await post('attachments', { name: 'input.txt', data: Buffer.from('more data').toString('base64') })
  expect(() => invite('unbound', '兼容性', [upload.body.id])).toThrow('附件不属于')
  host.store.cluster.attachments.bind([upload.body.id], chat.id, owner)
  expect(invite('attached', '兼容性', [upload.body.id]).meeting.id).toBe(id)
  await wait()
  expect(invite('attached', '兼容性', [upload.body.id]).meeting.state).toBe('idle')
  expect(inputs).toHaveLength(3)
  expect(meetings.get(id, owner)).toMatchObject({ attachment_ids: [upload.body.id], conclusion_version: 3 })
  expect(meetings.get(id, owner).entries.at(-2)).toMatchObject({ author: 'orchestrator', files: ['input.txt'] })
  meetings.update(id, { action: 'end', expected_version: meetings.get(id, actor).version }, { actor, idempotency_key: 'end' })
  expect(invite('reopen', '兼容性', [upload.body.id]).meeting.id).not.toBe(id)
  expect(meetings.get(id, actor).state).toBe('ended')
})

it('queues an additional master focus on a busy room, isolates different topics and never widens access', async () => {
  let release!: () => void
  const inputs: string[] = []
  host = clusterHost({ run: async (_role, input, _schema, signal) => {
    inputs.push(input)
    if (inputs.length === 1) await new Promise<void>(resolve => { release = resolve; signal.addEventListener('abort', () => resolve(), { once: true }) })
    return reply({ response: { text: '已讨论', next: 'done', draft: '' } })
  } })
  const actor = owner, meetings = host.orchestrator.meetings
  const chat = host.orchestrator.conversations.create({ project_id }, { actor, idempotency_key: 'conversation' }).conversation
  const invite = (key: string, focus: string, topic = '路线', network_access = false) =>
    meetings.inviteFromMaster({ project_id, conversation_id: chat.id, topic, focus, network_access }, { actor, idempotency_key: key }).meeting
  const { id } = invite('first', '预算')
  await vi.waitFor(() => expect(release).toBeDefined())
  expect(invite('new', '独立风险').id).toBe(id)
  const queued = invite('repeat', '独立风险').queued_messages!
  expect(queued).toHaveLength(1)
  expect(queued[0]?.invited_by).toBe('orchestrator')
  await expect(meetings.steer(id, queued[0]!.id, { target_id: 'speaker' }, { actor, idempotency_key: 'steer' })).rejects.toThrow('不能转为用户引导')
  expect(invite('different', '进度', '里程碑').id).not.toBe(id)
  expect(invite('online', '网络调查', '路线', true).id).not.toBe(id)
  expect(meetings.inviteFromMaster({ project_id, conversation_id: chat.id, topic: '路线', network_access: false, permission_mode: 'full' },
    { actor, idempotency_key: 'changed-permission' }).meeting.id).not.toBe(id)
  release()
  await vi.waitFor(() => expect(meetings.get(id, owner).state).toBe('idle'))
  const final = meetings.get(id, owner)
  expect(final.network_access).toBe(false)
  expect(final.queued_messages).toBeUndefined()
  expect(final.entries.filter(entry => entry.text.includes('独立风险')).map(entry => entry.author)).toEqual(['orchestrator'])
  expect(final.entries.some(entry => entry.text.includes('网络调查') || entry.text.includes('进度'))).toBe(false)
  expect(inputs.some(input => input.includes('独立风险'))).toBe(true)
})

it('preserves a paused room and its queued planner invitation until the owner continues', async () => {
  const inputs: string[] = []
  host = clusterHost({ run: async (_role, input) => {
    inputs.push(input)
    return reply({ response: { text: '已回答', next: 'done', draft: '' } })
  } })
  const actor = owner, meetings = host.orchestrator.meetings
  const chat = host.orchestrator.conversations.create({ project_id }, { actor, idempotency_key: 'conversation' }).conversation
  const invite = (focus: string) => meetings.inviteFromMaster({ project_id, conversation_id: chat.id, topic: '预算', focus },
    { actor, idempotency_key: focus }).meeting
  const first = invite('目标')
  meetings.update(first.id, { action: 'pause', expected_version: first.version }, { actor, idempotency_key: 'pause' })
  const later = invite('补充成本测算')
  expect(later).toMatchObject({ id: first.id, state: 'paused', end_reason: 'paused_by_user', queued_messages: [{ invited_by: 'orchestrator' }] })
  expect(inputs).toEqual([])
  meetings.update(first.id, { action: 'continue', expected_version: later.version }, { actor, idempotency_key: 'continue' })
  await vi.waitFor(() => expect(meetings.get(first.id, owner).state).toBe('idle'))
  expect(inputs.some(input => input.includes('补充成本测算'))).toBe(true)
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
