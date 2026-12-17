import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clusterHost } from './fixtures/cluster.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { Store } from '../src/app/store.ts'
import { parseSkillDocument } from '../src/cluster/skills.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'

let host: ReturnType<typeof clusterHost>
const headers = (key: string) => ({ 'idempotency-key': key })
const fields = { name: '材料核对', description: '核对数据和来源', content: '保留 Strength=0，null 为未测试。', expected_version: 0 }
beforeEach(() => { host = clusterHost() })
afterEach(() => host.close())
async function install() { return host.request('POST', 'project-skills', fields, headers('install')) }
async function select(agent: string, ids: string[], key = agent) {
  const profile = (await host.request('GET', 'agent-profiles')).body.find((item: { id: string }) => item.id === agent)
  const { id, version, ...body } = profile
  return host.request('PUT', `agent-profiles/${id}`, { ...body, skill_ids: ids, expected_version: version }, headers(`select-${key}`))
}

it('lists packaged skills without writes, installs once, and persists the library and individual selections across reopen', async () => {
  const before = host.store.db.prepare('SELECT * FROM kv').all()
  const initial = await host.request('GET', 'project-skills')
  expect(initial.body.items.map((item: { name: string }) => item.name)).toEqual(['dsh-superagent-feishu', 'dsh-superagent-github'])
  expect(host.store.db.prepare('SELECT * FROM kv').all()).toEqual(before)
  const saved = await install()
  expect(saved).toMatchObject({ status: 200, body: { name: fields.name, content: fields.content } })
  expect(await install()).toEqual(saved)
  await select('researcher', [saved.body.id])
  const reopened = new Store(String(host.store.db.prepare('PRAGMA database_list').get()!.file))
  try {
    const settings = new ClusterSettings(reopened)
    expect(settings.skills()).toMatchObject({ version: 1, items: expect.arrayContaining([saved.body]) })
    expect(settings.agents().find(agent => agent.id === 'researcher')?.skill_ids).toEqual([saved.body.id])
    expect(settings.resolveAgentSkills(settings.agents().find(agent => agent.id === 'researcher')!).skills).toEqual([{ id: saved.body.id, name: fields.name, content: fields.content }])
    expect(settings.resolveAgentSkills(settings.agents().find(agent => agent.id === 'analyst')!).skills).toEqual([])
  } finally { reopened.close() }
})

it('enforces versions, duplicate names, payload validation, origin and independent valid selections', async () => {
  expect((await host.request('POST', 'project-skills', fields)).status).toBe(400)
  expect((await host.request('POST', 'project-skills', fields, { ...headers('foreign'), origin: 'https://foreign.example' })).status).toBe(403)
  expect((await host.request('POST', 'project-skills', { ...fields, content: ' ' }, headers('empty'))).status).toBe(400)
  const saved = await install()
  expect((await host.request('POST', 'project-skills', { ...fields, name: 'changed' }, headers('install'))).status).toBe(409)
  expect((await host.request('POST', 'project-skills', fields, headers('stale'))).status).toBe(409)
  expect((await host.request('POST', 'project-skills', { ...fields, expected_version: 1 }, headers('duplicate'))).status).toBe(409)
  expect((await select('researcher', ['missing'], 'missing')).status).toBe(400)
  expect((await select('researcher', [saved.body.id, saved.body.id], 'repeated')).status).toBe(400)
  expect((await select('researcher', [saved.body.id])).status).toBe(200)
})

it('uninstalls atomically, clears references and versions affected profiles while retaining legacy text and approved snapshots', async () => {
  const saved = await install()
  await select('researcher', [saved.body.id]); await select('orchestrator', [saved.body.id])
  const settings = new ClusterSettings(host.store), researcher = settings.agents().find(agent => agent.id === 'researcher')!
  const snapshot = settings.reasoning(researcher)
  expect(snapshot.agent.skills[0]?.content).toBe(fields.content)
  expect((await host.request('DELETE', `project-skills/${saved.body.id}`, { expected_version: 0 }, headers('stale-delete'))).status).toBe(409)
  const result = await host.request('DELETE', `project-skills/${saved.body.id}`, { expected_version: 1 }, headers('uninstall'))
  expect(result.status).toBe(200)
  expect(await host.request('DELETE', `project-skills/${saved.body.id}`, { expected_version: 1 }, headers('uninstall'))).toEqual(result)
  expect(settings.agents().find(agent => agent.id === 'researcher')).toMatchObject({ skill_ids: [], version: 2 })
  expect(settings.agents().find(agent => agent.id === 'orchestrator')).toMatchObject({ skill_ids: [], version: 2 })
  expect(settings.agents().find(agent => agent.id === 'analyst')?.version).toBe(0)
  expect(settings.reasoning(settings.agents().find(agent => agent.id === 'researcher')!).agent.skills).toEqual([])
  expect(snapshot.agent.skills[0]?.content).toBe(fields.content)
  expect((await host.request('PUT', 'agent-profiles/researcher', { ...researcher, id: undefined, version: undefined, expected_version: researcher.version }, headers('stale-agent'))).status).toBe(409)
  const builtIn = settings.skills().items[0]!
  await host.request('DELETE', `project-skills/${builtIn.id}`, { expected_version: 2 }, headers('remove-builtin'))
  expect(new ClusterSettings(host.store).skills().items.some(item => item.id === builtIn.id)).toBe(false)
})

it('resolves only selected project skills into real master and child calls alongside legacy skills', async () => {
  host.close()
  const run = vi.fn<Reasoner['run']>(async role => ({ thread_id: role, turn_id: 'turn', output: role === 'orchestrator' ? { title: '检查', reply: '开始' } : { role, reply: 'ready' } }))
  host = clusterHost({ run })
  const saved = await install(); await select('researcher', [saved.body.id])
  const profile = new ClusterSettings(host.store).agents().find(agent => agent.id === 'researcher')!
  const { id, version, ...body } = profile
  await host.request('PUT', `agent-profiles/${id}`, { ...body, expected_version: version, skills: [{ id: 'legacy', name: '旧技能', content: '继续保留' }] }, headers('legacy'))
  const task = await host.request('POST', 'task-groups', { project_id: 'fixture-project', goal: '自检' }, headers('check'))
  await vi.waitFor(() => expect(host.store.cluster.groups.get(task.body.task.id)?.stage).toBe('self_checked'))
  expect(run.mock.calls.find(call => call[0] === 'researcher')?.[4]?.agent.skills.map(item => item.name)).toEqual(['旧技能', fields.name])
  expect(run.mock.calls.find(call => call[0] === 'analyst')?.[4]?.agent.skills).toEqual([])
  expect(run.mock.calls.find(call => call[0] === 'orchestrator')?.[4]?.agent.skills).toEqual([])
})

it('lets only the master install and uninstall through a bounded host protocol with actual receipts and audit records', async () => {
  host.close()
  const inputs: any[] = []
  const run = vi.fn<Reasoner['run']>(async (_role, text) => {
    const input = JSON.parse(text)
    inputs.push(input)
    if (inputs.length === 1) return { thread_id: 'master', turn_id: '1', output: { response: { action: 'install_skill', ...fields } } }
    if (inputs.length === 2) {
      return { thread_id: 'master', turn_id: '2', output: { response: { action: 'uninstall_skill', id: input.skill_results[0].result.id, expected_version: 1 } } }
    }
    return { thread_id: 'master', turn_id: '3', output: { response: { title: '管理 Skill', reply: '安装和卸载完成' } } }
  })
  host = clusterHost({ run })
  const task = await host.request('POST', 'task-groups', { goal: '安装材料核对 Skill，正文：保留 Strength=0，null 为未测试。安装后再卸载。' }, headers('manage'))
  await vi.waitFor(() => expect(host.store.cluster.groups.get(task.body.task.id)?.stage).toBe('replied'))
  expect(run).toHaveBeenCalledTimes(3)
  for (const [role, , , , config] of run.mock.calls) {
    expect(role).toBe('orchestrator'); expect(config?.context_protocol).toContain('Skill 管理协议')
  }
  expect(inputs.map(input => input.skill_capability.library.version)).toEqual([0, 1, 2])
  const installed = inputs[1].skill_results[0].result
  expect(installed).toMatchObject({ id: expect.any(String), name: fields.name, content: fields.content, version: 1 })
  expect(inputs[1].skill_results).toHaveLength(1)
  expect(inputs[2].native_context_delta.results['/skill_results']).toEqual({ offset: 1, length: 2 })
  expect(inputs[2].skill_results).toEqual([{ request: { action: 'uninstall_skill', id: installed.id, expected_version: 1 }, result: { deleted: installed.id } }])
  expect(new ClusterSettings(host.store).skills().version).toBe(2)
  expect(new ClusterSettings(host.store).skills().items.some(item => item.name === fields.name)).toBe(false)
  const audit = host.store.memory.entries.list(task.body.task.id).filter(entry => entry.kind === 'skill.management')
  expect(audit.map(entry => JSON.parse(entry.content))).toEqual([...inputs[1].skill_results, ...inputs[2].skill_results])
  expect(host.store.cluster.approvals.list(task.body.task.id)).toEqual([])
})

it('returns management errors to the master without changing the library or looping without a limit', async () => {
  host.close()
  const run = vi.fn<Reasoner['run']>(async (_role, text) => {
    const input = JSON.parse(text)
    for (const result of input.skill_results ?? []) expect(result.result.error).toContain('版本')
    return { thread_id: 'master', turn_id: '1', output: { response: { action: 'install_skill', ...fields, expected_version: 99 } } }
  })
  host = clusterHost({ run })
  const task = await host.request('POST', 'task-groups', { goal: '安装 Skill' }, headers('invalid-manage'))
  await vi.waitFor(() => expect(host.store.cluster.groups.get(task.body.task.id)?.planning?.state).toBe('failed'))
  expect(new ClusterSettings(host.store).skills().version).toBe(0)
  expect(run).toHaveBeenCalledTimes(9)
})

it('imports CRLF and multiline SKILL.md metadata and rejects empty or malformed documents', () => {
  expect(parseSkillDocument('---\r\nname: "data-check"\r\ndescription: >\r\n  Preserve real\r\n  measurements.\r\n---\r\n\r\nKeep zero.\r\n')).toEqual({ name: 'data-check', description: 'Preserve real measurements.', content: 'Keep zero.' })
  expect(() => parseSkillDocument('not a skill')).toThrow('YAML')
  expect(() => parseSkillDocument('---\nname: test\n---\n')).toThrow('为空')
})
