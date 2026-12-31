import { afterEach, expect, it, vi } from 'vitest'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clusterHost } from './fixtures/cluster.ts'
import { networkOnly, projectOperation, scopeReview } from '../src/cluster/operation-scope.ts'

const project_id = 'fixture-project', actor = 'local-owner'
const identity = () => ({ actor, idempotency_key: crypto.randomUUID() })
const headers = (key: string = crypto.randomUUID()) => ({ 'idempotency-key': key })
const command = 'item/commandExecution/requestApproval', change = 'item/fileChange/requestApproval'
const grant = 'item/permissions/requestApproval'
let host: ReturnType<typeof clusterHost> | undefined, base: string | undefined
function folders() {
  base = mkdtempSync(join(tmpdir(), 'permission-scopes-'))
  const root = join(base, 'demo'), sibling = join(base, 'demo-old')
  mkdirSync(join(root, 'build'), { recursive: true })
  mkdirSync(sibling)
  writeFileSync(join(sibling, 'outside.txt'), 'fixture')
  return { root, sibling }
}
afterEach(() => {
  host?.close()
  host = undefined
  if (base) rmSync(base, { recursive: true, force: true })
  base = undefined
})

it('persists project settings, refuses stale or foreign edits and retains active task snapshots', async () => {
  const h = host = clusterHost()
  const project = h.store.cluster.projects.get(project_id)!
  h.store.cluster.projects.add({ ...project, id: 'other' })
  h.store.cluster.projects.add({ ...project, id: 'foreign', owner: 'other-owner' })
  const save = (id: string, expected_version: number, permission_mode: string, key?: string) =>
    h.request('PUT', 'projects/' + id + '/permission', { expected_version, permission_mode }, headers(key))
  expect((await save('foreign', 0, 'full')).status).toBe(403)
  expect((await save(project_id, 0, 'invalid')).status).toBe(400)
  const result = await save(project_id, 0, 'auto', 'once')
  expect(result).toMatchObject({ status: 200, body: { id: project_id, permission_version: 1, permission_mode: 'auto' } })
  expect(await save(project_id, 0, 'auto', 'once')).toEqual(result)
  expect((await save(project_id, 0, 'full')).status).toBe(409)
  expect((await save('other', 0, 'auto', 'once')).status).toBe(409)
  expect(h.store.cluster.projects.get('other')?.permission_mode).toBeUndefined()
  expect(h.store.cluster.projects.get(project_id)?.version).toBe(project.version)
  const create = { title: '核对接口', goal: '核对项目接口', permission_mode: 'full' as const, project_id }
  const first = identity(), task = h.engine.createTaskGroup(create, first).task
  expect(task.permission_mode).toBe('auto')
  expect((await save(project_id, 1, 'ask')).body).toMatchObject({ permission_version: 2, permission_mode: 'ask' })
  expect(h.engine.createTaskGroup(create, first).task).toMatchObject({ id: task.id, permission_mode: 'auto' })
  expect(h.engine.createTaskGroup(create, identity()).task.permission_mode).toBe('ask')
  expect(h.engine.createTaskGroup({ ...create, project_id: 'other' }, identity()).task.permission_mode).toBe('full')
  const unassigned = h.engine.createTaskGroup({ ...create, project_id: undefined }, identity()).task
  expect(h.engine.assignTaskProject(unassigned.id, { expected_version: unassigned.version, project_id }, identity()).task.permission_mode).toBe('ask')
  expect(h.engine.taskGroup(task.id, actor).task.permission_mode).toBe('auto')
})

it.each(['ask', 'auto', 'full'] as const)('applies %s to the next chat, with no permission prompt for network alone', async mode => {
  const { root } = folders()
  const observed = vi.fn()
  const h = host = clusterHost({ run: async (_role, _text, _schema, _signal, _config, session) => {
    observed(session?.file_permission_mode, session?.network_access,
      await session!.request(command, { tool: 'WebFetch', arguments: { url: 'https://example.invalid/' } }),
      await session!.request(grant, { permissions: { network: { enabled: true } } }))
    return { thread_id: 'fixture', turn_id: 'fixture', output: { response: { title: '网络测试', reply: '完成。' } } }
  } })
  h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, working_directory: root })
  const saved = await h.request('PUT', 'projects/' + project_id + '/permission', { expected_version: 0, permission_mode: mode }, headers())
  expect(saved.status).toBe(200)
  const { body } = await h.request('POST', 'conversations', { project_id, text: '核对权限', permission_mode: mode === 'full' ? 'ask' : 'full' }, headers())
  const chat = () => h.orchestrator.conversations.page(body.conversation.id, actor)
  await vi.waitFor(() => expect(chat().messages[0]?.state).toBe('replied'))
  expect(observed).toHaveBeenCalledExactlyOnceWith(mode, true, { decision: 'accept' }, { permissions: { network: { enabled: true } }, scope: 'turn' })
  expect(chat().tools?.requests ?? []).toEqual([])
})

it('checks every source, destination, move and new parent under the actual root', () => {
  const { root, sibling } = folders(), outside = join(sibling, 'outside.txt')
  const file = { tool: 'Write', arguments: { file_path: 'build/输出目录/data.txt', content: 'example' } }
  const edits = { changes: [{ path: 'src/a.ts', kind: { type: 'update', movePath: 'src/b.ts' } }] }
  expect(projectOperation(root, change, file)).toBe(true)
  expect(projectOperation(root, change, edits)).toBe(true)
  expect(projectOperation(root, grant, { permissions: { network: true, fileSystem: { read: [root], write: [join(root, 'build')] } } })).toBe(true)
  expect(projectOperation(root, grant, { permissions: { network: true, fileSystem: { read: [root], write: [outside] } } })).toBe(false)
  expect(projectOperation(root, command, { command: "Copy-Item -LiteralPath 'a b' -Destination build/new" })).toBe(true)
  expect(projectOperation(root, command, { command: 'Get-Content -LiteralPath build/new' })).toBe(true)
  for (const params of [
    { ...file, cwd: sibling }, { ...file, destination: outside }, { ...file, grantRoot: outside },
    { ...file, extraFiles: [outside] }, { ...file, locations: [{ path: outside }] },
    { ...file, paths: ['src/a.ts', outside] }, { ...file, arguments: { ...file.arguments, destination_path: outside } },
    { changes: [{ path: 'src/a.ts', kind: { move_path: outside } }] },
    { changes: [{ path: 'src/a.ts', kind: { movePath: outside } }] },
    { changes: { 'a.txt': { type: 'update', move_path: outside } } },
    { ...edits, additionalPermissions: { fileSystem: { write: [outside] } } },
  ]) expect(scopeReview(root, change, params).decision).toBe('ask')
  for (const line of ['Get-Content ../demo-old/outside.txt', 'Get-Content a | Set-Content ../b',
    'Copy-Item src ../demo-old/out', 'cat a && cat ../b', 'node ./script.js', 'Get-Content $env:OTHER',
    'Invoke-WebRequest https://example.invalid/ -OutFile ../other']) {
    expect(scopeReview(root, command, { command: line, cwd: root }).decision).toBe('ask')
  }
  expect(projectOperation(undefined, change, file)).toBe(false)
})

it('does not treat a linked target or an output under a junction as a local file', () => {
  const { root, sibling } = folders()
  symlinkSync(sibling, join(root, 'redirect'), 'junction')
  linkSync(join(sibling, 'outside.txt'), join(root, 'alias.txt'))
  for (const file of ['redirect/outside.txt', 'redirect/new/file.txt', 'alias.txt'])
    expect(projectOperation(root, change, { tool: 'Write', arguments: { file_path: file } })).toBe(false)
})

it.each(['pwsh', 'bash'])('uses the actual %s workdir for relative operands and validates every parent', tool => {
  const { root, sibling } = folders()
  symlinkSync(sibling, join(root, 'build', 'redirect'), 'junction')
  const decision = (workdir: string, path: string, cwd = root) => scopeReview(root, command, {
    tool, kind: 'execute', harnessTool: true, escalation: false, cwd,
    arguments: { description: 'read', workdir, command: (tool === 'pwsh' ? 'Get-Content -LiteralPath ' : 'cat ') + path },
  }).decision
  expect(decision('build', 'local.txt')).toBe('approve')
  expect(decision('.', 'build/local.txt')).toBe('approve')
  expect(decision('build', '../sibling.txt')).toBe('approve')
  expect(decision('build', '../../demo-old/outside.txt')).toBe('ask')
  expect(decision('build', 'redirect/outside.txt')).toBe('ask')
  expect(decision('build', 'redirect/../local.txt')).toBe('ask')
  expect(decision('build', 'local.txt', sibling)).toBe('ask')
  expect(decision(sibling, 'local.txt')).toBe('ask')
})

it('permits network-only requests with nullable RPC fields and distinguishes combined operations', () => {
  const networkApprovalContext = { host: 'example.invalid', protocol: 'https', port: 443 }
  const net = { networkApprovalContext, availableDecisions: ['accept', 'decline'], command: null, cwd: null,
    approvalId: 'a', additionalPermissions: null, proposedExecpolicyAmendment: null, proposedNetworkPolicyAmendments: null }
  expect(networkOnly(command, net)).toBe(true)
  expect(networkOnly(command, { ...net, availableDecisions: ['decline'] })).toBe(false)
  expect(networkOnly(command, { ...net, command: 'cat ../a' })).toBe(false)
  expect(networkOnly(command, { ...net, additionalPermissions: { fileSystem: { read: ['../a'] } } })).toBe(false)
  expect(networkOnly(command, { tool: 'search_web', arguments: { Query: 'example' } })).toBe(true)
  expect(networkOnly(command, { tool: 'WebFetch', arguments: { url: 'file:///test' } })).toBe(false)
  expect(networkOnly(command, { tool: 'WebFetch', arguments: { url: 'https://example.invalid/', output_path: '../a' } })).toBe(false)
  expect(networkOnly(grant, { permissions: { network: true, fileSystem: { write: ['../a'] } } })).toBe(false)
})

it.each(['approve', 'reject', 'full'] as const)('keeps an external file grant separate from default networking (%s)', async variant => {
  const { root, sibling } = folders()
  const permissions = { network: { enabled: true }, fileSystem: { read: [join(sibling, 'outside.txt')] } }
  const result = vi.fn()
  const h = host = clusterHost({ run: async (_role, _text, _schema, _signal, _config, session) => {
    result(await session!.request(grant, { permissions }))
    return { thread_id: 'fixture', turn_id: 'fixture', output: { response: { title: '权限', reply: '完成。' } } }
  } })
  h.store.cluster.projects.save({ ...h.store.cluster.projects.get(project_id)!, working_directory: root,
    permission_mode: variant === 'full' ? 'full' : 'auto' })
  const { body } = await h.request('POST', 'conversations', { project_id, text: '文件权限测试' }, headers())
  const id = body.conversation.id, requests = () => h.orchestrator.conversations.tools.state(id).requests
  if (variant !== 'full') {
    await vi.waitFor(() => expect(requests()[0]).toMatchObject({ method: grant, state: 'pending' }))
    expect(result).not.toHaveBeenCalled()
    h.orchestrator.conversations.tools.answer(id, requests()[0]!.id, { decision: variant }, actor)
  }
  await vi.waitFor(() => expect(result).toHaveBeenCalledExactlyOnceWith({ permissions: variant === 'reject' ? {} : permissions, scope: 'turn' }))
  expect(requests()).toHaveLength(variant === 'full' ? 0 : 1)
})
