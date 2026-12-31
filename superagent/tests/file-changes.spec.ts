import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { clusterHost } from './fixtures/cluster.ts'
import { bindFileChanges, fileChanges, observeFileChanges, purgeFileChanges } from '../src/cluster/file-changes.ts'
import { linkedFile } from '../src/cluster/file-links.ts'
import { appendMemory } from '../src/cluster/memory-store.ts'
import { deliveryHost } from './fixtures/task-delivery.ts'
import { TaskDelivery } from '../src/cluster/delivery.ts'
import { classifyChanges, type VerificationWindow } from '../src/cluster/verification-window.ts'
import { canonical } from '../src/cluster/file-storage.ts'

let h: ReturnType<typeof clusterHost> | undefined
const directories: string[] = []
const directory = () => { mkdirSync(resolve('.cache'), { recursive: true }); const path = mkdtempSync(resolve('.cache', 'agents-changes-')); directories.push(path); return path }
afterEach(() => { h?.close(); h = undefined; for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
function setup() {
  h = clusterHost()
  const root = directory(), task = h.engine.createTaskGroup({ title: '自动文件清单', goal: '核查文件' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() }).task
  return { root, id: task.id, observe: () => observeFileChanges(h!.store, task.id, 'local-owner', { directory: root }) }
}
function verification(history: number) {
  const { root, id } = setup(), store = h!.store
  const observe = () => observeFileChanges(store, id, 'local-owner', { directory: root }, new Set(), true)
  const previous = observe()
  for (let index = 0; index < history; index++) writeFileSync(join(root, 'prior-' + index), 'old')
  previous.finish()
  const review = () => {
    const current = observe()
    return () => {
      const summary = current.finish()!
      const window: VerificationWindow = { inputs: [], review: [], incidents: [] }
      classifyChanges(store, new TaskDelivery(store, () => new Date().toISOString()), root, window, [canonical(join(root, 'report'))], [], summary)
      return { summary, incidents: window.incidents, history: fileChanges(store, id, 'local-owner') }
    }
  }
  return { root, review }
}
it.each([0, 255, 256])('14 isolates current verifier changes from %i cumulative entries', count => {
  const { root, review } = verification(count), finish = review()
  writeFileSync(join(root, 'report'), 'new')
  const { summary, incidents, history } = finish()
  expect(summary).toMatchObject({ partial: false, files: [{ path: 'report', kind: 'added' }], verification: { unreadable: [] } })
  expect(incidents).toEqual([])
  expect(history.partial).toBe(count === 256)
  expect(history.files).toHaveLength(Math.min(256, count + 1))
})
it('14 keeps observing after a history overflow, including later overwrites and deletions', () => {
  const { root, review } = verification(256)
  writeFileSync(join(root, 'a'), 'old')
  writeFileSync(join(root, 'z'), 'old')
  const finish = review()
  writeFileSync(join(root, 'a'), 'replacement')
  unlinkSync(join(root, 'z'))
  const { summary, incidents } = finish()
  expect(summary.files).toMatchObject([{ path: 'a', kind: 'modified' }, { path: 'z', kind: 'deleted' }])
  expect(incidents.map(row => row.path).sort()).toEqual(['a', 'z'])
  expect(incidents.every(row => row.kind === 'unresolved')).toBe(true)
})
it('14 leaves a real incomplete scan or more than 256 new changes unresolved', () => {
  const { root, review } = verification(0), missing = review()
  renameSync(root, root + '-hidden')
  try {
    expect(missing()).toMatchObject({ summary: { partial: true, verification: { unreadable: ['.'] } }, incidents: [{ path: '.', kind: 'unresolved' }] })
  } finally { renameSync(root + '-hidden', root) }
  const overflow = review()
  for (let index = 0; index < 257; index++) writeFileSync(join(root, 'new-' + index), 'new')
  const { summary, incidents } = overflow()
  expect(summary.partial).toBe(true)
  expect(incidents).toContainEqual(expect.objectContaining({ path: '.', kind: 'unresolved' }))
})
it('observes script outputs, text edits, deletions and binary bytes, with exact net changes across runs', () => {
  const { root, id, observe } = setup()
  writeFileSync(join(root, 'edit.txt'), 'first\nold\nlast\n')
  writeFileSync(join(root, 'deleted.txt'), 'remove\n')
  const first = observe()
  first.event('native.tool', { kind: 'edit', rawInput: { file_path: 'edit.txt' } })
  first.event('native.tool', { kind: 'edit', rawInput: { file_path: 'deleted.txt' } })
  writeFileSync(join(root, 'edit.txt'), 'first\nnew\nlast\n')
  writeFileSync(join(root, 'created.txt'), '0\nnull\n')
  writeFileSync(join(root, 'binary.bin'), Buffer.from([0, 1, 2]))
  unlinkSync(join(root, 'deleted.txt')); first.finish(); first.finish()
  const rows = fileChanges(h!.store, id, 'local-owner').files
  expect(rows).toMatchObject([
    { path: 'binary.bin', kind: 'added', bytes: 3 }, { path: 'created.txt', kind: 'added', added: 2, removed: 0 },
    { path: 'deleted.txt', kind: 'deleted', added: 0, removed: 1 }, { path: 'edit.txt', kind: 'modified', added: 1, removed: 1 },
  ])
  expect(rows[0]!.added).toBeUndefined()
  expect(rows[3]!.diff).toContain('-old\n+new')
  const next = observe()
  writeFileSync(join(root, 'edit.txt'), 'first\nold\nlast\n')
  unlinkSync(join(root, 'created.txt')); next.finish()
  expect(fileChanges(h!.store, id, 'local-owner').files.map(file => file.path)).toEqual(['binary.bin', 'deleted.txt'])
})
it('supplements generated directories from native events without using model-reported file lists', () => {
  const { root, id, observe } = setup()
  mkdirSync(join(root, '.cache')); writeFileSync(join(root, '.cache', 'check.mjs'), 'old\n')
  const changes = observe()
  changes.event('item/started', { item: { type: 'fileChange', changes: [{ path: '.cache/check.mjs' }] } })
  writeFileSync(join(root, '.cache', 'check.mjs'), 'new\n')
  changes.event('tool.call', { arguments: { file_path: 'script.txt' } })
  writeFileSync(join(root, 'script.txt'), 'actual output')
  changes.finish()
  expect(fileChanges(h!.store, id, 'local-owner').files).toMatchObject([
    { path: '.cache/check.mjs', kind: 'modified', added: 1, removed: 1 }, { path: 'script.txt', kind: 'added' },
  ])
})
it('does not follow directory aliases, enumerate credentials or accept external tool paths', () => {
  const { root, id, observe } = setup(), outside = directory()
  mkdirSync(join(root, '.aws')); writeFileSync(join(root, '.aws', 'credentials'), 'sensitive')
  writeFileSync(join(root, '.env.local'), 'sensitive'); writeFileSync(join(outside, 'outside.txt'), 'before')
  symlinkSync(outside, join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  const changes = observe()
  changes.event('item/started', { item: { changes: [{ path: join(outside, 'outside.txt') }, { path: '.env.local' }, { path: 'alias/outside.txt' }] } })
  writeFileSync(join(root, '.env.local'), 'updated secret'); writeFileSync(join(outside, 'outside.txt'), 'after')
  writeFileSync(join(root, 'safe.txt'), 'real')
  changes.finish()
  expect(fileChanges(h!.store, id, 'local-owner').files.map(file => file.path)).toEqual(['safe.txt'])
  expect(readFileSync(join(outside, 'outside.txt'), 'utf8')).toBe('after')
})
it('preserves owner boundaries and exposes only public metadata, then removes records on purge', async () => {
  const { root, id, observe } = setup(), changes = observe()
  writeFileSync(join(root, '__proto__'), 'a\n'); changes.finish()
  expect(fileChanges(h!.store, id, 'local-owner').files[0]?.path).toBe('__proto__')
  expect(() => fileChanges(h!.store, id, 'someone-else')).toThrow('不属于')
  expect((await h!.request('GET', 'file-changes?scope_id=missing')).status).toBe(404)
  const result = await h!.request('GET', 'file-changes?scope_id=' + id)
  expect(result.status).toBe(200); expect(result.body.scope_id).toBe(id)
  expect(result.body.files[0]).not.toHaveProperty('diff')
  expect((await h!.request('GET', 'file-changes?scope_id=' + id + '&details=1')).body.files[0].diff).toContain('+a')
  expect(result.body).not.toHaveProperty('base'); expect(result.body).not.toHaveProperty('owner'); expect(JSON.stringify(result.body)).not.toContain(root.replaceAll('\\', '\\\\'))
  bindFileChanges(h!.store, id, 'local-owner', 'reply')
  purgeFileChanges(h!.store, id)
  expect(fileChanges(h!.store, id, 'local-owner').files).toEqual([])
  expect(() => fileChanges(h!.store, id, 'local-owner', true, 'reply')).toThrow('不存在')
})
it.each([false, true])('automatically observes actual ordinary-chat writes even when the call fails (%s)', async failure => {
  const root = directory()
  const run = vi.fn(async (_role, _input, _schema, _signal, _config, native) => {
    writeFileSync(join(native.directory, 'output.txt'), 'actual output')
    if (failure) throw new Error('synthetic failure')
    return { output: { response: { title: '实际写入', reply: '已生成文件。' } }, thread_id: 'fixture', turn_id: 'fixture' }
  })
  h = clusterHost({ run })
  h.store.cluster.projects.add({ id: 'changes-project', name: '文件观察', owner: 'local-owner', working_directory: root, created_at: '' })
  const created = await h.request('POST', 'conversations', { project_id: 'changes-project', text: '生成文件', permission_mode: 'full' }, { 'idempotency-key': crypto.randomUUID() })
  const id = created.body.conversation.id
  await vi.waitFor(() => expect(h!.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe(failure ? 'failed' : 'replied'))
  expect(run).toHaveBeenCalledTimes(1)
  const instruction = JSON.parse(run.mock.calls[0]![1]).reporting_instruction
  expect(instruction).not.toMatch(/先说结论|短答不套模板|Markdown 标题|短段落|加粗|无文件变更|无遗留/)
  for (const rule of ['SHA-256', '用户或验收标准要求', '风险和未验证项',
    '结构化字段和验收证据仍按要求完整提交']) expect(instruction).toContain(rule)
  expect(instruction).toContain('文件汇总卡片展示路径和变更清单')
  expect(instruction).toContain('完整路径')
  expect(instruction).toContain('不编造清单或声称统计完整')
  expect(fileChanges(h.store, id, 'local-owner').files).toMatchObject([{ path: 'output.txt', kind: 'added' }])
  const ref = h.orchestrator.conversations.page(id, 'local-owner').messages[0]!.file_changes_ref
  expect(ref).toBe('chat:' + created.body.messages[0].id)
  expect(fileChanges(h.store, id, 'local-owner', true, ref).files).toMatchObject([{ path: 'output.txt', kind: 'added' }])
})
it('binds ordinary-chat changes to their own reply, leaves follow-up chat empty, and freezes the old diff', async () => {
  const root = directory()
  let calls = 0
  h = clusterHost({ run: async (_role, _input, _schema, _signal, _config, native) => {
    calls++
    if (calls === 1) writeFileSync(join(native!.directory, 'first.txt'), 'first\n')
    if (calls === 3) { writeFileSync(join(native!.directory, 'first.txt'), 'updated\n'); writeFileSync(join(native!.directory, 'second.txt'), 'second\n') }
    return { thread_id: 'chat', turn_id: 'turn-' + calls, output: { response: { title: '文件观察', reply: '第 ' + calls + ' 次答复' } } }
  } })
  h.store.cluster.projects.add({ id: 'turn-project', name: '分轮文件', owner: 'local-owner', created_at: '', working_directory: root })
  const created = await h.request('POST', 'conversations', { text: '写文件', project_id: 'turn-project' }, { 'idempotency-key': crypto.randomUUID() })
  const id = created.body.conversation.id
  const settled = async (seq: number) => { await vi.waitFor(() => expect(h!.orchestrator.conversations.page(id, 'local-owner').messages.at(-1)?.state).toBe('replied')); return h!.orchestrator.conversations.page(id, 'local-owner').messages[seq - 1]! }
  const first = await settled(1), frozen = fileChanges(h.store, id, 'local-owner', true, first.file_changes_ref)
  await h.request('POST', `conversations/${id}/messages`, { text: '解释一下' }, { 'idempotency-key': crypto.randomUUID() })
  expect((await settled(2)).file_changes_ref).toBeUndefined()
  await h.request('POST', `conversations/${id}/messages`, { text: '继续修改' }, { 'idempotency-key': crypto.randomUUID() })
  const third = await settled(3)
  expect(third.file_changes_ref).not.toBe(first.file_changes_ref)
  expect(fileChanges(h.store, id, 'local-owner', true, first.file_changes_ref)).toEqual(frozen)
  const thirdFiles = fileChanges(h.store, id, 'local-owner', true, third.file_changes_ref).files
  expect(thirdFiles).toMatchObject([{ path: 'first.txt', kind: 'modified', added: 1, removed: 1 }, { path: 'second.txt', kind: 'added' }])
  expect(thirdFiles[0]!.diff).toContain('-first\n+updated')
})
it('keeps reply snapshots and their original directory stable across later observations and rejects cross-reply paths', async () => {
  const { root, id, observe } = setup(), first = observe()
  writeFileSync(join(root, 'first.txt'), 'original\n'); first.finish()
  const ref = bindFileChanges(h!.store, id, 'local-owner', 'delivery:first')!
  const frozen = fileChanges(h!.store, id, 'local-owner', true, ref)
  const laterRoot = directory(), later = observeFileChanges(h!.store, id, 'local-owner', { directory: laterRoot })
  writeFileSync(join(laterRoot, 'first.txt'), 'other directory\n'); writeFileSync(join(laterRoot, 'second.txt'), 'new\n'); later.finish()
  bindFileChanges(h!.store, id, 'local-owner', ref)
  expect(fileChanges(h!.store, id, 'local-owner', true, ref)).toEqual(frozen)
  expect(linkedFile(h!.store, id, 'local-owner', 'first.txt', ref).data.toString()).toBe('original\n')
  expect(() => linkedFile(h!.store, id, 'local-owner', 'second.txt', ref)).toThrow('不属于')
  expect(() => fileChanges(h!.store, id, 'other-owner', true, ref)).toThrow('不属于')
  expect((await h!.request('GET', `file-changes?scope_id=${id}&reply_id=${encodeURIComponent(ref)}&details=1`)).body.files).toEqual(frozen.files)
  expect((await h!.request('GET', `file-changes?scope_id=missing&reply_id=${encodeURIComponent(ref)}`)).status).toBe(404)
})
it('reuses the existing preview route for an observed standalone workspace', () => {
  const { root, id, observe } = setup(), changes = observe()
  writeFileSync(join(root, '报告 (终稿).txt'), 'Strength=0\nmissing=null'); changes.finish()
  expect(linkedFile(h!.store, id, 'local-owner', '报告 (终稿).txt').data.toString()).toBe('Strength=0\nmissing=null')
  expect(() => linkedFile(h!.store, id, 'local-owner', '../outside.txt')).toThrow('文件无法读取')
})
it('includes registered results without inventing disk changes or replacing their frozen preview', () => {
  const { id } = setup()
  h!.store.cluster.deliveries.save(id, { artifacts: [{ id: 'frozen', name: '报告.pdf', path: 'output/报告.pdf', bytes: 15, revision: 1,
    media_type: 'application/pdf', sha256: '0'.repeat(64), ticket_id: 'maker', assignment_id: 'attempt', agent_id: 'agent', plan_hash: 'plan', created_at: '' }], checks: [] })
  expect(fileChanges(h!.store, id, 'local-owner').files).toEqual([{ path: 'output/报告.pdf', kind: 'registered', bytes: 15,
    artifact: { task_id: id, id: 'frozen', name: '报告.pdf' } }])
})
it('observes real dispatched work items without counting its own SQLite writes as user files', async () => {
  const native = deliveryHost({ run: async (role, input, _schema, _signal, _config, session) => {
    const candidates = JSON.parse(input).delivery_candidates
    if (role !== 'verifier') writeFileSync(join(session!.directory, 'result.txt'), 'Strength=0\nuntested=null\n')
    return { thread_id: role, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '受控文件检查完成', delivery: role !== 'verifier'
      ? { files: [{ path: 'result.txt', name: '结果.txt' }], checks: [] }
      : { files: [], checks: candidates.map((file: { id: string; sha256: string }) => ({ artifact_id: file.id, sha256: file.sha256,
        status: 'passed', method: '核对测试文件', evidence: '保留实测零值和未测试标记。' })) } } }
  } })
  try {
    const task = native.prepare(); native.effects.start(); await native.effects.idle()
    const summary = fileChanges(native.store, task.task.id, 'local-owner')
    expect(summary.files.map(file => file.path)).toEqual(['result.txt'])
    expect(summary.files[0]).toMatchObject({ kind: 'added', added: 2, removed: 0, artifact: { task_id: task.task.id } })
    expect(native.engine.taskGroup(task.task.id, 'local-owner').task.stage).toBe('verifying')
  } finally { await native.close() }
})
it.each([11999, 12000, 12001, 24001])('retains exact Unicode text with the new storage boundary (%s characters)', size => {
  const { id } = setup(), content = '字'.repeat(size - 2) + '🙂'
  const entry = { task_group_id: id, scope: '', key: 'long', kind: 'agent.reply', actor: 'orchestrator', trust: 'context' as const,
    at: new Date().toISOString(), content, source_ids: [] }
  const saved = appendMemory(h!.store.memory, entry)
  expect(saved.map(part => part.content).join('')).toBe(content)
  expect(saved.every(part => part.content.length <= 12000)).toBe(true)
  expect(saved.map(part => part.key)).toEqual(Array.from({ length: Math.ceil(size / 12000) }, (_, index) => 'long:' + index * 12000))
  expect(appendMemory(h!.store.memory, entry)).toEqual(saved)
})
it('keeps historical 6000-character chunk identities on a repeated append after upgrading', () => {
  const { id } = setup(), content = '原始数值0与null\n'.repeat(1500)
  const entry = { task_group_id: id, scope: '', key: 'legacy', kind: 'agent.reply', actor: 'orchestrator', trust: 'context' as const,
    at: '', content, source_ids: [] }
  const saved = []
  for (let offset = 0; offset < content.length; offset += 6000) {
    const part = content.slice(offset, offset + 6000)
    saved.push(h!.store.memory.entries.add({ ...entry, key: 'legacy:' + offset, content: part, hash: 'sha256:' + createHash('sha256').update(part).digest('hex') }))
  }
  expect(appendMemory(h!.store.memory, entry)).toEqual(saved)
  expect(saved.map(part => part.content).join('')).toBe(content)
})
it('skips after-scan for pure-chat and read-only tool turns', () => {
  const { root, id, observe } = setup()
  const pureChat = observe()
  pureChat.event('session.started', { thread_id: 't1' })
  pureChat.event('session.turn', { turn_id: 't1:1' })
  pureChat.event('native.result', { thread_id: 't1' })
  writeFileSync(join(root, 'external-noise.txt'), 'not from agent')
  expect(pureChat.finish()?.files).toEqual([])
  expect(fileChanges(h!.store, id, 'local-owner').files).toEqual([])

  const readOnly = observe()
  readOnly.event('session.started', { thread_id: 't2' })
  readOnly.event('native.tool', { sessionUpdate: 'tool_call', toolCallId: 'r1', kind: 'read', title: 'read_file', rawInput: { file_path: 'external-noise.txt' } })
  readOnly.event('native.tool', { sessionUpdate: 'tool_call_update', toolCallId: 'r1', kind: 'read', title: 'read_file', status: 'completed' })
  readOnly.event('native.tool', { message: { content: [{ type: 'tool_use', name: 'Grep', input: { path: 'external-noise.txt' } }] } })
  writeFileSync(join(root, 'external-noise-2.txt'), 'still ignored on readonly turn')
  expect(readOnly.finish()?.files).toEqual([])
})
it('surfaces AGY error messages verbatim on formal dispatched work items', async () => {
  const native = deliveryHost({ run: async () => { throw new Error('AGY 网络连接异常，本轮返回空响应；请检查网络或代理连接。') } })
  try {
    const task = native.prepare(); native.effects.start(); await native.effects.idle()
    expect(native.engine.taskGroup(task.task.id, 'local-owner').task.blocker).toContain('AGY 网络连接异常，本轮返回空响应')
  } finally { await native.close() }
})
it('respects .gitignore and expanded generated directories while keeping credentials isolated', () => {
  const { root, id, observe } = setup()
  writeFileSync(join(root, '.gitignore'), '*.log\n!keep.log\nignored-dir/\n!.env.local\n')
  const changes = observe()
  mkdirSync(join(root, '.artifacts'), { recursive: true })
  mkdirSync(join(root, '.next'), { recursive: true })
  mkdirSync(join(root, 'coverage'), { recursive: true })
  mkdirSync(join(root, 'vendor'), { recursive: true })
  mkdirSync(join(root, 'ignored-dir'), { recursive: true })
  writeFileSync(join(root, '.artifacts', 'bundle.bin'), 'artifact')
  writeFileSync(join(root, '.next', 'cache.json'), '{}')
  writeFileSync(join(root, 'coverage', 'lcov.info'), 'SF:a')
  writeFileSync(join(root, 'vendor', 'pkg.js'), 'module.exports={}')
  writeFileSync(join(root, 'ignored-dir', 'skip.txt'), 'skip')
  writeFileSync(join(root, 'debug.log'), 'ignored')
  writeFileSync(join(root, 'keep.log'), 'kept\n')
  writeFileSync(join(root, '.env.local'), 'SECRET=1')
  writeFileSync(join(root, 'src.ts'), 'export const x = 1\n')
  changes.finish()
  expect(fileChanges(h!.store, id, 'local-owner').files.map(file => file.path)).toEqual(['keep.log', 'src.ts'])
})
it('handles files larger than 8 MiB without false partial flag or reading unchanged large files', () => {
  const { root, id, observe } = setup()
  const nineMiB = Buffer.alloc(9 * 1024 * 1024, 0x41)
  writeFileSync(join(root, 'existing-large.bin'), nineMiB)

  // Unchanged 9 MiB file must not trigger partial=true or appear as changed.
  const first = observe()
  first.event('native.tool', { kind: 'edit', rawInput: { file_path: 'note.txt' } })
  writeFileSync(join(root, 'note.txt'), 'small\n')
  const firstSummary = first.finish()!
  expect(firstSummary.partial).toBe(false)
  expect(firstSummary.files.map(file => file.path)).toEqual(['note.txt'])

  // Newly added 9 MiB file records bytes without diff and without partial=true.
  const second = observe()
  second.event('native.tool', { kind: 'execute', title: 'Generate binary' })
  writeFileSync(join(root, 'created-large.bin'), nineMiB)
  const secondSummary = second.finish()!
  expect(secondSummary.partial).toBe(false)
  expect(secondSummary.files).toEqual([{ path: 'created-large.bin', kind: 'added', bytes: nineMiB.length }])
  expect(fileChanges(h!.store, id, 'local-owner').partial).toBe(false)
})
it('ignores missing paths referenced by read-only and mutating tool events during a mutating turn', () => {
  const { root, id, observe } = setup()
  writeFileSync(join(root, 'README.md'), 'old\n')
  const changes = observe()
  changes.event('native.tool', { kind: 'read', title: 'read_file', rawInput: { file_path: 'missing-readonly.txt' } })
  changes.event('tool.call', { name: 'write_file', arguments: { file_path: 'missing-mutating.txt' } })
  changes.event('native.tool', { kind: 'edit', rawInput: { file_path: 'README.md' } })
  writeFileSync(join(root, 'README.md'), 'new\n')
  const summary = changes.finish()!
  expect(summary.files.map(file => file.path)).toEqual(['README.md'])
  expect(fileChanges(h!.store, id, 'local-owner').files.map(file => file.path)).toEqual(['README.md'])
})
it('does not report referenced directory paths as added files during a mutating turn', () => {
  const { root, id, observe } = setup()
  mkdirSync(join(root, 'src', 'nested'), { recursive: true })
  writeFileSync(join(root, 'README.md'), 'old\n')
  const changes = observe()
  changes.event('native.tool', { kind: 'search', title: 'list_dir', rawInput: { path: 'src' } })
  changes.event('tool.call', { name: 'shell', arguments: { path: 'src/nested' } })
  changes.event('native.tool', { kind: 'edit', rawInput: { file_path: 'README.md' } })
  writeFileSync(join(root, 'README.md'), 'updated\n')
  const summary = changes.finish()!
  expect(summary.files.map(file => file.path)).toEqual(['README.md'])
  expect(summary.files[0]).toMatchObject({ path: 'README.md', kind: 'modified' })
  expect(fileChanges(h!.store, id, 'local-owner').files.map(file => file.path)).toEqual(['README.md'])
})
it('does not let read-only tool calls exhaust MAX_TRACKED and still captures .cache writes via hints', () => {
  const { root, id, observe } = setup()
  mkdirSync(join(root, '.cache'), { recursive: true })
  const changes = observe()
  for (let i = 0; i < 300; i++) {
    changes.event('native.tool', { kind: 'read', title: 'read_file', rawInput: { file_path: `probe-${i}.txt` } })
  }
  changes.event('native.tool', { kind: 'edit', rawInput: { file_path: '.cache/generated.txt' } })
  writeFileSync(join(root, '.cache', 'generated.txt'), 'ok\n')
  const summary = changes.finish()!
  expect(summary.partial).toBe(false)
  expect(summary.files).toMatchObject([{ path: '.cache/generated.txt', kind: 'added', added: 1, removed: 0 }])
  const stored = fileChanges(h!.store, id, 'local-owner')
  expect(stored.partial).toBe(false)
  expect(stored.files.map(file => file.path)).toEqual(['.cache/generated.txt'])
})
