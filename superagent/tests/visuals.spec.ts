import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { clusterHost } from './fixtures/cluster.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { Conversations } from '../src/cluster/conversations.ts'
import { RuntimeSecrets } from '../src/cluster/runtime-secrets.ts'
import { prepareVisuals, readArtifact, artifactFile, artifactContent } from '../src/cluster/visuals.ts'
import { CHAT_VISUAL_PROTOCOL, VISUAL_PROTOCOL, VisualBlockSchema, type VisualBlock } from '../src/cluster/visual-model.ts'
import { managementHandler } from '../src/app/http.ts'
import { clusterRoutes } from '../src/app/cluster-http.ts'
import { Store } from '../src/app/store.ts'

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII='
const chart: VisualBlock = { type: 'chart', chart_type: 'line', title: '实测', labels: ['A', 'B', 'C'], series: [{ name: '值', values: [0, null, -2] }] }
const clean: (() => void)[] = []
afterEach(() => { for (const close of clean.splice(0).reverse()) close() })
function setup() {
  const host = clusterHost(), directory = mkdtempSync(join(tmpdir(), 'agents-visual-'))
  clean.push(() => { host.close(); rmSync(directory, { recursive: true, force: true }) })
  const task = host.engine.createTaskGroup({ title: '预览', goal: '预览成果' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() }).task
  return { ...host, directory, scope: { id: task.id, owner: task.owner, directory } }
}
it('registers path files and inline images with unchanged source, persists across reopen and checks scope', async () => {
  const h = setup(); writeFileSync(join(h.directory, 'result.txt'), 'original')
  const blocks = prepareVisuals(h.store, h.scope, [{ type: 'file', source: 'result.txt', name: '结果.txt' }, { type: 'image', source: 'data:image/png;base64,' + png, alt: '小图' }])!
  expect(blocks[0]).toMatchObject({ type: 'file', source: 'result.txt' }); expect(blocks.every(block => block.artifact_id && !block.error)).toBe(true)
  writeFileSync(join(h.directory, 'result.txt'), 'changed')
  const original = readArtifact(h.store, blocks[0]!.artifact_id!, h.scope.id, h.scope.owner)
  expect(original.data).toBe(''); expect(original.file).toMatchObject({ state: 'ready', relative_path: 'result.txt' })
  await expect(artifactContent(h.store, original.id, h.scope.id, h.scope.owner, false)).rejects.toMatchObject({ code: 'hash_mismatch' })
  original.file!.state = 'dirty'; original.file!.error_code = 'hash_mismatch'
  const reopened = new Store(h.store.path)
  try { expect(readArtifact(reopened, original.id, h.scope.id, h.scope.owner)).toEqual(original) } finally { reopened.close() }
  expect(() => readArtifact(h.store, original.id, 'other-task', h.scope.owner)).toThrow('当前对话')
  expect(() => readArtifact(h.store, original.id, h.scope.id, 'someone-else')).toThrow('当前对话')
  expect(prepareVisuals(h.store, { id: h.scope.id, owner: h.scope.owner }, [{ type: 'file', source: 'artifact:' + original.id, name: '再次下载' }])![0]?.error).toBeUndefined()
  const fetched = await h.request('GET', `artifacts/${original.id}?scope_id=${h.scope.id}`)
  expect(fetched.status).toBe(200); expect(fetched.body.sha256).toBe(original.sha256)
  const listed = await h.request('GET', `artifacts?scope_id=${h.scope.id}`)
  expect(listed.status).toBe(200); expect(listed.body).toHaveLength(2)
  expect(listed.body.find((file: any) => file.id === original.id)).toMatchObject({ name: original.name, bytes: original.bytes, sha256: original.sha256 })
  expect(listed.body.every((file: any) => !('data' in file) && !('owner' in file))).toBe(true)
  expect((await h.request('GET', 'artifacts?scope_id=other-task')).status).toBe(404)
  const other = h.engine.createTaskGroup({ title: '其他会话', goal: '保持文件隔离' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() }).task
  expect((await h.request('GET', `artifacts?scope_id=${other.id}`)).body).toEqual([])
})
it('rejects traversal, credential files, symlink escapes and local reads in a text-only chat without losing other blocks', () => {
  const h = setup(), outside = join(h.directory, 'outside'), project = join(h.directory, 'project')
  mkdirSync(outside); mkdirSync(project); writeFileSync(join(outside, 'secret.txt'), 'private'); writeFileSync(join(project, '.env.local'), 'credential')
  symlinkSync(outside, join(project, 'escape'), 'junction')
  const blocks = prepareVisuals(h.store, { ...h.scope, directory: project }, [
    { type: 'file', source: '../outside/secret.txt', name: 'escape.txt' }, { type: 'file', source: 'escape/secret.txt', name: 'junction.txt' },
    { type: 'file', source: '.env.local', name: 'env.txt' }, chart,
  ])!
  expect(blocks.slice(0, 3).every(block => block.error && !block.artifact_id)).toBe(true); expect(blocks[3]).toEqual(chart)
  expect(prepareVisuals(h.store, { id: h.scope.id, owner: h.scope.owner }, [{ type: 'file', source: join(project, '.env.local'), name: 'env' }])![0]?.error).toContain('没有获准')
  expect(h.store.keys('visual-artifact:')).toHaveLength(0)
})
it('reports malformed charts and fake images, while registering large file paths', () => {
  const h = setup(); writeFileSync(join(h.directory, 'large.dat'), Buffer.alloc(8 * 1024 * 1024 + 1))
  const result = prepareVisuals(h.store, h.scope, [{ ...chart, labels: ['A'] }, { type: 'image', source: 'data:image/png;base64,YmFk', alt: 'bad' }, { type: 'file', source: 'large.dat', name: 'large' }])!
  expect(result.slice(0, 2).every(block => !!block.error)).toBe(true); expect(result[2]?.error).toBeUndefined(); expect(h.store.keys('visual-artifact:')).toHaveLength(1)
  expect(readArtifact(h.store, result[2]!.artifact_id!, h.scope.id, h.scope.owner)).toMatchObject({ data: '', bytes: 8 * 1024 * 1024 + 1, file: { state: 'ready' } })
  expect(VisualBlockSchema.safeParse({ ...chart, series: [{ name: 'bad', values: [Infinity] }] }).success).toBe(false)
})
it('snapshots local Markdown images without rewriting text, skips literal code and accepts container file data', () => {
  const h = setup(); writeFileSync(join(h.directory, 'figure.png'), Buffer.from(png, 'base64'))
  const text = '![图](figure.png)\n```md\n![literal](not-a-file.png)\n```'
  const blocks = prepareVisuals(h.store, h.scope, undefined, text)!
  expect(blocks).toHaveLength(1); expect(blocks[0]).toMatchObject({ inline: true, source: 'figure.png', artifact_id: expect.any(String) })
  const inline = prepareVisuals(h.store, { id: h.scope.id, owner: h.scope.owner }, [{ type: 'file', name: 'container.csv', source: 'data:text/csv;base64,' + Buffer.from('x,y\n0,1').toString('base64') }])![0]!
  expect(inline.error).toBeUndefined(); expect(readArtifact(h.store, inline.artifact_id!, h.scope.id, h.scope.owner).media_type).toBe('text/csv')
})
const fence = (kind: string, body: string) => ['```' + kind, body, '```'].join('\n')
const download = (source: string) => fence('agents-file', JSON.stringify({ source, name: '结果.txt' }))
it('registers only opted-in final Markdown resources, deduplicates them and preserves their original versions', async () => {
  const h = setup(), html = '<title>对照</title><button>显示结果</button>'
  writeFileSync(join(h.directory, 'result.txt'), 'original')
  const text = [fence('agents-html', html), download('result.txt'), download('result.txt'), fence('agents-html', html)].join('\n')
  expect(prepareVisuals(h.store, h.scope, undefined, text)).toBeUndefined()
  const scope = { ...h.scope, markdownResources: true }
  const result = prepareVisuals(h.store, scope, undefined, text)!
  expect(result).toEqual([
    expect.objectContaining({ type: 'html', inline: true, code: html, artifact_id: expect.any(String) }),
    expect.objectContaining({ type: 'file', inline: true, source: 'result.txt', name: '结果.txt', artifact_id: expect.any(String) }),
  ])
  const reopened = new Store(h.store.path)
  try {
    const page = await artifactContent(reopened, result[0]!.artifact_id!, scope.id, scope.owner, true)
    expect(page.headers['content-security-policy']).toContain('sandbox allow-scripts')
    expect(page.headers['content-security-policy']).toContain("connect-src 'none'")
    const id = result[1]!.artifact_id!
    const file = readArtifact(reopened, id, scope.id, scope.owner)
    expect(file.file?.relative_path).toBe('result.txt')
    expect(file.data).toBe('')
    writeFileSync(join(h.directory, 'result.txt'), 'changed')
    await expect(artifactContent(reopened, id, scope.id, scope.owner, false)).rejects.toMatchObject({ code: 'hash_mismatch' })
  } finally { reopened.close() }
  expect(h.store.keys('visual-artifact:')).toHaveLength(2)
})
it('keeps quoted, ordinary, incomplete and nested examples inert without suppressing valid Markdown images', () => {
  const h = setup(), scope = { ...h.scope, markdownResources: true }
  const example = [fence('agents-html', '<button>示例</button>'), download('result.txt'), '![示例](hidden.png)'].join('\n')
  const text = [fence('html', '<script>window.example=1</script>'), fence('json', '{"source":"result.txt","name":"结果.txt"}'),
    '````markdown', example, '````', example.split('\n').map(line => '> ' + line).join('\n'),
    '![图](https://example.com/a.png)', '```agents-html', '![示例](hidden.png)', '<p>未结束'].join('\n')
  expect(prepareVisuals(h.store, scope, undefined, text)).toEqual([{ type: 'image', source: 'https://example.com/a.png', inline: true, alt: '图' }])
  expect(h.store.keys('visual-artifact:')).toHaveLength(0)
})
it('does not grant extra file access from Markdown and checks the owner before registration', () => {
  const h = setup(), scope = { ...h.scope, markdownResources: true }
  const project = join(h.directory, 'project')
  mkdirSync(project)
  writeFileSync(join(project, '.env.local'), 'private')
  writeFileSync(join(h.directory, 'outside.txt'), 'outside')
  const files = ['../outside.txt', '.env.local', 'artifact:' + crypto.randomUUID()].map(download).join('\n')
  const denied = prepareVisuals(h.store, { ...scope, directory: project }, undefined, files)!
  expect(denied).toHaveLength(3)
  expect(denied.every(block => block.inline && block.error && !block.artifact_id)).toBe(true)
  const textOnly = prepareVisuals(h.store, { ...scope, directory: undefined }, undefined, download('outside.txt'))!
  expect(textOnly[0]?.error).toContain('没有获准')
  prepareVisuals(h.store, { ...scope, owner: 'other-owner' }, undefined, [download('outside.txt'), fence('agents-html', '<button>测试</button>')].join('\n'))
  expect(h.store.keys('visual-artifact:')).toHaveLength(0)
})
it('links only exact published versions and keeps downloads available after removing a private copy', async () => {
  const h = setup(), directory = join(h.directory, 'copy'), publishedDirectory = join(h.directory, 'project')
  const scope = { ...h.scope, markdownResources: true, directory, publishedDirectory }
  for (const root of [directory, publishedDirectory]) {
    mkdirSync(root)
    writeFileSync(join(root, 'result.txt'), 'delivered')
    writeFileSync(join(root, 'changed.txt'), root === directory ? 'old' : 'new')
  }
  writeFileSync(join(publishedDirectory, 'extra.txt'), 'other')
  const sources = ['result.txt', join(directory, 'result.txt'), join(publishedDirectory, 'result.txt'), 'changed.txt', 'extra.txt']
  const blocks = prepareVisuals(h.store, scope, undefined, sources.map(download).join('\n'))!
  expect(blocks).toHaveLength(5)
  expect(blocks.slice(3).every(block => block.error && !block.artifact_id)).toBe(true)
  expect(h.store.keys('visual-artifact:')).toHaveLength(3)
  rmSync(join(directory, 'result.txt'))
  for (const block of blocks.slice(0, 3)) {
    const artifact = readArtifact(h.store, block.artifact_id!, scope.id, scope.owner)
    expect(artifact).toMatchObject({ directory: publishedDirectory, file: { relative_path: 'result.txt' } })
    if (process.platform !== 'win32') continue
    const download = await artifactContent(h.store, artifact.id, scope.id, scope.owner, false)
    if (!('stream' in download)) throw new Error('预期为已登记的文件下载。')
    try {
      const chunks = []
      for await (const data of download.stream) chunks.push(data)
      expect(Buffer.concat(chunks).toString('utf8')).toBe('delivered')
    } finally { await download.close() }
  }
})
it('keeps plain chat downloads linked to the project after releasing the direct lease', async () => {
  const h = deliveryHost({ run: async () => { throw new Error('Unexpected dispatch') } }, undefined, true)
  vi.stubEnv('CLUSTER_HOST_TOOLS', '1')
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', '[]')
  const secrets = vi.spyOn(RuntimeSecrets.prototype, 'read').mockReturnValue(undefined)
  try {
    const chats = new Conversations(h.store, h.effects, h.engine)
    const { conversation, sent_message_id } = chats.start({ project_id: 'delivery-project', permission_mode: 'auto', text: '生成文件并提供下载' }, deliveryIdentity())
    const answer = (output: string) => ({ output, thread_id: crypto.randomUUID(), turn_id: crypto.randomUUID() })
    let directory = ''
    await chats.run(conversation.id, sent_message_id!, () => ({
      capabilities: { text: true, host_tools: true, steer: 'unsupported', attribution: 'native', intermediate: 'native', streaming: false },
      async run(_role, _input, _schema, _signal, _config, session) {
        expect(session!.host_tools!.definitions.map(tool => tool.name)).not.toContain('agents_display')
        if (!session!.direct_workspace) {
          expect(await session!.host_tools!.execute('agents_request_workspace', {}, 'ask', 'thread')).toMatchObject({ state: 'submitted' })
          return answer('开始。')
        }
        directory = session!.directory
        writeFileSync(join(directory, 'result.txt'), 'published')
        return answer(download('result.txt'))
      },
    }), h.settings, new AbortController().signal)
    const message = chats.page(conversation.id, 'local-owner').messages[0]!
    expect(message, message.error).toMatchObject({ state: 'replied', reply: download('result.txt'),
      blocks: [{ type: 'file', inline: true, artifact_id: expect.any(String) }] })
    expect(directory).toBe(h.directory)
    expect(existsSync(directory)).toBe(true)
    expect(readFileSync(join(h.directory, 'result.txt'), 'utf8')).toBe('published')
    expect(readArtifact(h.store, message.blocks![0]!.artifact_id!, conversation.id, 'local-owner'))
      .toMatchObject({ directory: h.directory, file: { relative_path: 'result.txt', state: 'ready' } })
  } finally {
    secrets.mockRestore()
    vi.unstubAllEnvs()
    await h.close()
  }
})
it('retains visual plan messages while keeping plan approval and execution separate', async () => {
  const h = clusterHost({ run: async () => ({ thread_id: 'plan-visual', turn_id: 'plan', output: { title: '图示计划', steps: [
    { id: 'one', role: 'analyst', agent_id: 'analyst', title: '检查', acceptance: '核对原值', depends_on: [], references: [] },
  ], blocks: [chart] } }) }); clean.push(h.close)
  const created = await h.request('POST', 'task-groups', { goal: '先生成计划图', mode: 'plan', project_id: 'fixture-project' }, { 'idempotency-key': crypto.randomUUID() }), id = created.body.task.id
  await vi.waitFor(() => expect(h.store.cluster.groups.get(id)?.stage).toBe('awaiting_plan_approval'))
  expect(h.store.memory.entries.list(id).find(entry => entry.kind === 'agent.reply')?.blocks).toEqual([chart])
  expect(h.store.cluster.groups.get(id)?.grant_id).toBeUndefined(); expect(h.store.tickets.list()).toHaveLength(0)
})
it('serves sandboxed HTML and exact file downloads only through the same-origin resource boundary', async () => {
  const h = setup(), html = '<button onclick="this.textContent=2">1</button><script>window.fixture=1</script>'
  const block = prepareVisuals(h.store, h.scope, [{ type: 'html', code: html, title: '交互' }])![0]!
  const artifact = readArtifact(h.store, block.artifact_id!, h.scope.id, h.scope.owner), file = artifactFile(artifact, true)
  expect(file.headers['content-security-policy']).toContain("connect-src 'none'"); expect(file.headers['content-security-policy']).toContain('sandbox allow-scripts')
  expect(file.headers['content-security-policy']).not.toContain('allow-same-origin'); expect(file.data.toString()).toContain(html)
  const handler = managementHandler(clusterRoutes(h.store, h.engine, h.orchestrator), 4178)
  async function request(headers: Record<string, string>, action = 'preview') {
    let status = 0, responseHeaders: Record<string, string> = {}, data: Buffer = Buffer.alloc(0)
    await handler({ method: 'GET', url: `/orchestrator/api/artifacts/${artifact.id}/${action}?scope_id=${h.scope.id}`, headers: { host: '127.0.0.1:4178', ...headers } } as IncomingMessage,
      { writeHead: (code: number, values: Record<string, string>) => { status = code; responseHeaders = values }, end: (value: string | Buffer) => { data = Buffer.from(value) } } as unknown as ServerResponse)
    return { status, headers: responseHeaders, data }
  }
  expect((await request({})).status).toBe(403)
  expect((await request({ 'sec-fetch-site': 'cross-site' })).status).toBe(403)
  expect((await request({ 'sec-fetch-site': 'same-origin', host: 'attacker.test' })).status).toBe(403)
  expect((await request({ 'sec-fetch-site': 'same-origin' })).status).toBe(200)
  const download = await request({ 'sec-fetch-site': 'same-origin' }, 'download')
  expect(download.headers['content-disposition']).toContain('attachment;'); expect(download.data.toString()).toBe(html)
})
it('persists visual replies in independent chats, keeps them in follow-up context and purges project resources', async () => {
  const run = vi.fn(async () => ({ thread_id: 'visual-chat', turn_id: 'one', output: { title: '独立聊天', reply: '请看图表。', blocks: [chart, { type: 'html', title: '交互', code: '<button>继续</button>' }] } }))
  const h = clusterHost({ run }); clean.push(h.close)
  const created = await h.request('POST', 'conversations', { text: '画图', project_id: 'fixture-project' }, { 'idempotency-key': crypto.randomUUID() }), id = created.body.conversation.id
  await vi.waitFor(() => expect(h.orchestrator.conversations.page(id, 'local-owner').messages[0]?.state).toBe('replied'))
  const page = h.orchestrator.conversations.page(id, 'local-owner'), resource = page.messages[0]!.blocks![1]!.artifact_id!
  expect(page.messages[0]!.blocks![0]).toEqual(chart); expect(h.store.cluster.groups.list()).toHaveLength(0)
  await h.request('POST', `conversations/${id}/messages`, { text: '延续图表' }, { 'idempotency-key': crypto.randomUUID() })
  await vi.waitFor(() => expect(h.orchestrator.conversations.page(id, 'local-owner').messages[1]?.state).toBe('replied'))
  const call = (run.mock.calls as unknown as Parameters<import('../src/executor/adapters/codex-reasoner.ts').Reasoner['run']>[])[1]!
  expect(call[5]?.resumed_thread).toBe('visual-chat')
  expect(JSON.parse(call[1])).not.toHaveProperty('conversation')
  expect(call[1]).not.toContain('chart_type')
  expect(call[4]?.context_protocol).toContain(CHAT_VISUAL_PROTOCOL)
  expect(call[4]?.context_protocol).not.toContain(VISUAL_PROTOCOL)
  // Losing the native binding must restore the visual history without duplicating it on confirmed continuations.
  for (const key of h.store.keys('cluster-runtime-session:' + id + ':master:')) h.store.delete(key)
  await h.request('POST', `conversations/${id}/messages`, { text: '恢复图表' }, { 'idempotency-key': crypto.randomUUID() })
  await vi.waitFor(() => expect(h.orchestrator.conversations.page(id, 'local-owner').messages[2]?.state).toBe('replied'))
  const restored = (run.mock.calls as unknown as Parameters<import('../src/executor/adapters/codex-reasoner.ts').Reasoner['run']>[])[2]!
  expect(restored[5]?.resumed_thread).toBeUndefined()
  expect(restored[1]).toContain('chart_type')
  expect(restored[4]?.context_protocol).toContain(CHAT_VISUAL_PROTOCOL)
  expect(readArtifact(h.store, resource, id, 'local-owner').media_type).toBe('text/html')
  const project = h.store.cluster.projects.get('fixture-project')!
  await h.request('DELETE', 'projects/fixture-project', { expected_version: project.version ?? 1 }, { 'idempotency-key': crypto.randomUUID() })
  const removed = await h.request('DELETE', 'projects/fixture-project/permanent', { expected_version: (h.store.cluster.projects.get('fixture-project')!.version), confirm_name: project.name }, { 'idempotency-key': crypto.randomUUID() })
  expect(removed.status).toBe(200); expect(h.store.keys('visual-artifact:')).toHaveLength(0)
})
