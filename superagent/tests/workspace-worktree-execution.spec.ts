/** Real Git, Engine, dispatch, publication and GC. Only the two model replies are controlled. */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync, truncateSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expect, it } from 'vitest'
import { canonical } from '../src/cluster/file-storage.ts'
import { approveProjectGit, previewProjectGit, type GitPreviewInput } from '../src/cluster/workspace-git.ts'
import { integrationHead } from '../src/cluster/workspace-integration.ts'
import { listWorkspaces, loadWorkspace, prepareWorkspace, recycleWorkspace, resumeWorkspace, transitionWorkspace, validateWorkspace } from '../src/cluster/workspace-store.ts'
import { pin } from '../src/cluster/workspace-handles.ts'
import { deliveryHost, deliveryIdentity, decideDelivery } from './fixtures/task-delivery.ts'

const id = 'delivery-project', owner = 'local-owner'
type Host = ReturnType<typeof deliveryHost>
function git(cwd: string, ...args: string[]) {
  const binary = process.platform === 'win32' ? resolve(process.env.ProgramFiles!, 'Git/cmd/git.exe') : '/usr/bin/git'
  const empty = process.platform === 'win32' ? 'NUL' : '/dev/null'
  return execFileSync(binary, ['--no-optional-locks', '-c', 'core.hooksPath=' + empty, '-c', 'core.autocrlf=false',
    '-c', 'user.email=local@invalid', '-c', 'user.name=AGENTS', ...args], { cwd, windowsHide: true, encoding: 'utf8',
    env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' } }).trim()
}
function policy(h: Host, action: GitPreviewInput['action']) {
  const req = { action, expected_version: 1, files: [] }, actor = deliveryIdentity()
  const { basis } = previewProjectGit(h.store, id, req, actor)
  approveProjectGit(h.store, id, { ...req, approved: true, basis }, actor)
  return basis
}
function seed(h: Host) {
  const dir = h.directory
  expect(existsSync(join(dir, '.git'))).toBe(false)
  git(dir, 'init', '--quiet', '--template=', '--', '.')
  expect(canonical(git(dir, 'rev-parse', '--show-toplevel'))).toBe(canonical(dir))
  writeFileSync(join(dir, 'source.txt'), 'original\n')
  writeFileSync(join(dir, '稳定.txt'), 'clean\n')
  writeFileSync(join(dir, 'removed.txt'), 'to delete')
  writeFileSync(join(dir, '.gitignore'), 'cache/\n')
  git(dir, 'add', '--', 'source.txt', '稳定.txt', 'removed.txt', '.gitignore')
  git(dir, 'commit', '--quiet', '-m', 'Synthetic fixture')
  git(dir, 'rm', '--quiet', '--', 'removed.txt')
  writeFileSync(join(dir, 'source.txt'), 'staged\n')
  git(dir, 'add', '--', 'source.txt')
  writeFileSync(join(dir, 'source.txt'), 'working\r\n')
  writeFileSync(join(dir, 'local.txt'), 'untracked')
  writeFileSync(join(dir, '.env'), 'omitted fixture')
  h.dispatcher.policy.workspacePolicy = 'host'
  return policy(h, 'manage')
}
function trees(dir: string) {
  return git(dir, 'worktree', 'list', '--porcelain').split(/\r?\n/).filter(line => line.startsWith('worktree ')).map(line => canonical(line.slice(9)))
}
function assertDirectory(root: string, dir: string) {
  expect(canonical(dir)).not.toBe(canonical(root))
  expect(trees(root)).toContain(canonical(dir))
  expect(canonical(git(dir, 'rev-parse', '--show-toplevel'))).toBe(canonical(dir))
  expect(canonical(git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'))).toBe(canonical(join(root, '.git')))
  expect(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
  expect(git(dir, 'show', ':source.txt')).toBe('working')
  expect(readFileSync(join(dir, 'source.txt'), 'utf8')).toBe('working\r\n')
  expect(readFileSync(join(dir, '稳定.txt'), 'utf8')).toBe('clean\n')
  expect(readFileSync(join(dir, 'local.txt'), 'utf8')).toBe('untracked')
  for (const name of ['removed.txt', '.env']) expect(existsSync(join(dir, name))).toBe(false)
}

it('runs parallel producers and an independent verifier inside separate registered trees, publishes and unregisters only owned trees', async () => {
  const calls: string[] = []
  const h = deliveryHost({ async run(role, raw, _schema, _signal, _config, session) {
    const dir = session!.directory, thread_id = crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    session!.submission?.('accepted')
    session!.assertWork!()
    expect(session!.isolated_workspace).toBe(true)
    assertDirectory(h.directory, dir)
    expect(existsSync(join(dir, 'cache.img'))).toBe(false)
    expect(existsSync(join(h.directory, 'result.txt'))).toBe(false)
    calls.push(dir)
    if (role === 'executor') {
      const name = JSON.parse(raw).work_item.id === 'write' ? 'result.txt' : 'side.txt'
      writeFileSync(join(dir, name), 'verified value')
      return { thread_id, turn_id, output: { state: 'ready', summary: '完成',
        delivery: { files: [{ name, path: name }], checks: [] } } }
    }
    const input = JSON.parse(raw), artifact = input.delivery_candidates[0]
    expect(input.delivery_candidates).toHaveLength(2)
    expect(readFileSync(join(dir, 'side.txt'), 'utf8')).toBe('verified value')
    const evidence = readFileSync(join(dir, artifact.path), 'utf8')
    expect(evidence).toBe('verified value')
    writeFileSync(join(dir, input.verify_scratch_dir, 'proof.txt'), evidence)
    return { thread_id, turn_id, output: { state: 'ready', summary: '核对通过', delivery: { files: [],
      checks: input.delivery_candidates.map((item: {id:string;sha256:string}) => ({ artifact_id: item.id, sha256: item.sha256, evidence, method: '独立比对', status: 'passed' })) } } }
  } }, undefined, true)
  try {
    const basis = seed(h), initial = trees(h.directory), index = readFileSync(join(h.directory, '.git/index'))
    const before = git(h.directory, 'rev-parse', 'HEAD')
    writeFileSync(join(h.directory,'cache.img'),'')
    truncateSync(join(h.directory,'cache.img'),69206016)
    const { task, grant, envelope } = h.prepare([
      { id: 'write', title: '写文件', role: 'executor', acceptance: '生成结果', depends_on: [], write_paths: ['result.txt','local.txt'], output_files: ['result.txt'] },
      { id: 'side', title: '并行写入', role: 'executor', acceptance: '生成结果', depends_on: [], write_paths: ['side.txt'], output_files: ['side.txt'] },
      { id: 'check', title: '核对', role: 'verifier', acceptance: '逐字对比', depends_on: ['write','side'], write_paths: [] }], undefined, ['native'], 2)
    for (const scope of [envelope, grant?.scope]) expect(scope).toMatchObject({ workspace_access: 'worktree', workspace_policy: basis, workspace_git_native: true })
    h.effects.start()
    await h.effects.idle()
    const current = () => h.engine.taskGroup(task.id, owner)
    expect(new Set(calls).size, JSON.stringify([current().task.blocker,current().work_items])).toBe(3)
    expect(integrationHead(h.store, task.id)?.state, current().task.blocker).toBe('published')
    const saved = listWorkspaces(h.store)
    expect(saved.length).toBeGreaterThanOrEqual(4)
    expect(new Set(saved.map(w => w.worktree?.privateId)).size).toBe(saved.length)
    expect(trees(h.directory)).toHaveLength(initial.length + saved.length)
    for (const w of saved) {
      expect(w.state).toBe('delivered')
      expect(w.native?.commit).toBe(w.worktree!.head)
      expect(readdirSync(dirname(w.directory))).toEqual(['tree'])
    }
    expect(readFileSync(join(h.directory, 'result.txt'), 'utf8')).toBe('verified value')
    expect(decideDelivery(h, task.id).task.stage).toBe('completed')
    await h.effects.idle()
    expect(listWorkspaces(h.store).map(w => w.state)).toEqual(saved.map(() => 'recycled'))
    expect(trees(h.directory)).toEqual(initial)
    expect(git(h.directory, 'rev-parse', 'HEAD')).toBe(before)
    expect(readFileSync(join(h.directory, '.git/index'))).toEqual(index)
    expect(readFileSync(join(h.directory, 'source.txt'), 'utf8')).toBe('working\r\n')
    expect(git(h.directory, 'show', ':source.txt')).toBe('staged')
  } finally { await h.close() }
}, 90000)

it('rejects a change of branch at the same commit during preparation, launch or resume', async () => {
  const h = deliveryHost({ async run() { throw new Error('unexpected') } }, undefined, true)
  try {
    const worktreeGrant = seed(h), root = canonical(h.directory)
    const input = { root, owner, projectId: id, key: 'branch', authorization: 'branch', writes: ['local.txt'], valid: () => true, worktreeGrant, nativeGit: true as const }
    const original = git(root, 'symbolic-ref', 'HEAD')
    git(root, 'branch', 'same-commit')
    const swap = () => git(root, 'symbolic-ref', 'HEAD', 'refs/heads/same-commit')
    const w = prepareWorkspace(h.store, input)
    swap()
    expect(() => validateWorkspace(h.store, w.id, input)).toThrow(/分支/)
    expect(() => transitionWorkspace(h.store, w.id, 'running')).toThrow(/分支/)
    transitionWorkspace(h.store, w.id, 'stopped')
    expect(() => resumeWorkspace(h.store, w.id, input)).toThrow(/分支/)
    git(root, 'symbolic-ref', 'HEAD', original)
    expect(resumeWorkspace(h.store, w.id, input).id).toBe(w.id)
    const initial = trees(root)
    expect(() => prepareWorkspace(h.store, { ...input, key: 'swap', checkpoint(step) {
      if (step === 'intent') swap()
    } })).toThrow(/分支/)
    expect(trees(root)).toEqual(initial)
  } finally { await h.close() }
}, 90000)

it('rejects legacy grants and preserves a busy or revoked Git Worktree', async () => {
  const h = deliveryHost({ async run() { throw new Error('unexpected') } }, undefined, true)
  try {
    const basis = seed(h), root = canonical(h.directory), initial = trees(root)
    const input = { root, owner, projectId: id, authorization: 'current', key: 'edit', valid: () => true,
      writes: ['local.txt'], nativeGit: true as const, worktreeGrant: basis }
    for (const old of [{ worktreeGrant: false as const }, { nativeGit: undefined }])
      expect(() => prepareWorkspace(h.store, { ...input, ...old }))
        .toThrowError(expect.objectContaining({ code: 'workspace_git_scope' }))
    expect(trees(root)).toEqual(initial)
    expect(listWorkspaces(h.store)).toHaveLength(0)
    const next = prepareWorkspace(h.store, { ...input, key: 'managed' })
    assertDirectory(root, next.directory)
    if (process.platform === 'win32' && process.arch === 'x64') {
      const busy = prepareWorkspace(h.store, { ...input, key: 'busy', worktreeGrant: basis })
      transitionWorkspace(h.store, busy.id, 'stopped')
      transitionWorkspace(h.store, busy.id, 'delivered')
      const held = pin(join(busy.directory, '.git'), busy.worktree!.markerId, false, false)
      try {
        expect(() => recycleWorkspace(h.store, busy.id)).toThrow()
        expect(loadWorkspace(h.store, busy.id).state).toBe('delivered')
        expect(readFileSync(join(busy.directory, '稳定.txt'), 'utf8')).toBe('clean\n')
      } finally { held.close() }
      expect(recycleWorkspace(h.store, busy.id).state).toBe('recycled')
    }
    policy(h, 'disable')
    expect(() => transitionWorkspace(h.store, next.id, 'running')).toThrow()
    expect(() => prepareWorkspace(h.store, { ...input, worktreeGrant: basis })).toThrow(/授权/)
    expect(trees(root)).toHaveLength(initial.length + 1)
  } finally { await h.close() }
}, 90000)
