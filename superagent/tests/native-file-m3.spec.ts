/** Real files and tools; provider/native accounts are not used in these protocol checks. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { listenForFetch } from './fixtures/http-listener.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readRange, searchFile } from '../src/executor/adapters/file-read-tools.ts'
import { readDocument } from '../src/cluster/document-read.ts'
import { AgentsTools, HarnessTools } from '../src/executor/adapters/dsh-runtime.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { docx, pptx, xlsx } from './fixtures/office.ts'
import { scanPdf } from './fixtures/scan-pdf.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { textFileApi } from './fixtures/file-api.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { attachmentReasoner } from '../src/cluster/attachment-context.ts'
import { createCanvas } from '@napi-rs/canvas'
import { PlanningWeb } from '../src/cluster/planning-web.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'

const cleanup: (() => unknown | Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks() })
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'native-file-m3-')), project = join(directory, 'project')
  mkdirSync(project); cleanup.push(() => rmSync(directory, { recursive: true, force: true }))
  return { directory, project }
}
const signal = () => new AbortController().signal
const session = (directory: string): NativeSession => ({ directory, purpose: 'master_readonly', read_only: true, permission_mode: 'ask', network_access: true,
  event: vi.fn(), request: vi.fn(async () => ({ decision: 'decline' })) })

it('reads beyond 2MiB and resumes long UTF-8 lines at exact original byte boundaries', async () => {
  const { project } = fixture(), file = join(project, 'big.txt'), prefix = 'first\n' + '中'.repeat(800000) + '\n'
  writeFileSync(file, prefix + 'Strength=0\nUntested=null')
  const tail = await readRange(file, { offset: 3, limit: 2 }, signal())
  expect(tail).toMatchObject({ text: 'Strength=0\nUntested=null', complete: true })
  const text = '中🙂'.repeat(17000), long = join(project, 'long.txt'); writeFileSync(long, text)
  let offset = 0, result = ''
  while (offset < Buffer.byteLength(text)) {
    const page = await readRange(long, { byte_offset: offset, byte_length: 65536 }, signal())
    result += page.text; expect(page.text).not.toContain('�'); offset = page.next_byte_offset ?? Buffer.byteLength(text)
  }
  expect(result).toBe(text)
  const matches = await searchFile(file, 'Strength=0', 0, 1, signal())
  expect(matches.matches).toEqual([{ byte_offset: Buffer.byteLength(prefix) }]); expect(matches.complete).toBe(false)
  expect(await searchFile(file, 'Strength=0', matches.next_byte_offset!, 10, signal())).toMatchObject({ matches: [], complete: true })
})
it('preserves CRLF, UTF-8 BOMs in the middle of text and rejects stale byte continuations', async () => {
  const { project } = fixture(), file = join(project, 'segments.txt')
  const original = '边界🙂\r\n\ufeff第二段\n末尾'
  writeFileSync(file, original)
  const first = await readRange(file, { offset: 1, limit: 1 }, signal())
  const next = await readRange(file, { byte_offset: first.next_byte_offset!, version: first.version }, signal())
  expect(first.text + next.text).toBe(original)
  writeFileSync(file, 'changed')
  await expect(readRange(file, { byte_offset: first.next_byte_offset!, version: first.version }, signal())).rejects.toThrow('project_version_changed')
  await expect(searchFile(file, '末尾', 0, 1, signal(), first.version)).rejects.toThrow('project_version_changed')
})
it('uses real API regex and directory tools through the registry with version-bound continuation', async () => {
  const { project } = fixture()
  const scope = { ...session(project), purpose: undefined }
  const tools = await AgentsTools.create(scope, signal()); cleanup.push(() => tools.close())
  const file = join(project, 'checked.txt')
  writeFileSync(file, '中'.repeat(12000) + 'hit-0\r\n' + Array.from({ length: 220 }, (_, i) => 'hit-' + (i + 1)).join('\n'))
  writeFileSync(join(project, 'excluded.txt'), 'x'.repeat(65533) + 'password=hidden')
  const args = { pattern: 'hit-[0-9]+', include: '*.txt' }
  const query = (cursor?: string) => tools.execute(crypto.randomUUID(), 'grep', { ...args, ...cursor ? { cursor } : {} })
  const result: any = await query()
  expect(result.isError, JSON.stringify(result.error)).toBe(false)
  expect(result.value.truncated).toBe(true)
  let found = result.value.text, cursor = result.value.next_cursor
  while (cursor) {
    const more: any = await query(cursor)
    expect(more.isError, JSON.stringify(more.error)).toBe(false)
    found += more.value.text; cursor = more.value.next_cursor
  }
  expect(found.match(/hit-\d+/g)).toEqual(Array.from({ length: 221 }, (_, i) => 'hit-' + i))
  const page: any = await query()
  writeFileSync(file, 'replacement')
  expect((await query(page.value.next_cursor)).isError).toBe(true)
  for (const [name, args] of [['list_directory', { path: '.' }], ['glob', { pattern: '*.txt' }]] as const) {
    const result = await tools.execute(crypto.randomUUID(), name, args)
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result.value)).toContain('checked.txt')
    expect(JSON.stringify(result.value)).not.toContain('excluded.txt')
  }
}, 20000)
it.each(['docx', 'xlsx', 'pptx'] as const)('extracts selected %s positions in the owned worker', async format => {
  const { project } = fixture(), file = join(project, 'source.' + format)
  writeFileSync(file, await ({ docx, xlsx, pptx })[format]())
  expect(await readDocument(file, { inspect: true }, signal())).toMatchObject({ format, read: false })
  const range = format === 'xlsx' ? { start: 2, end: 2, start_column: 1, end_column: 5 } : { start: 1, end: 1 }
  const result = await readDocument(file, range, signal())
  expect(result).toMatchObject({ format, complete: true, range: { start: range.start, end: range.end } })
  if (format === 'docx') {
    expect(result.items).toEqual([{ index: 1, text: '保留原始数据 & 单位' }])
    expect((await readDocument(file, { start: 1, end: 1, section: 'tables' }, signal())).items[0].text).toEqual([['强度 MPa', '0']])
  }
  if (format === 'xlsx') expect(result.cells).toMatchObject([{ address: 'A2', value: 0 }, { address: 'B2', value: null }, { address: 'C2', value: 1.2345 },
    { address: 'D2', formula: 'A2*2', cached_result: 0, cached_result_available: true }, { address: 'E2', formula: 'A2+1', cached_result: null, cached_result_available: false }])
  if (format === 'pptx') { expect(result.text).toContain('Strength=0'); expect(result.text).toContain('逐页备注'); expect(result.text).not.toContain('Untested=null') }
}, 20000)
it('inspects a PDF and renders only selected original pages, with explicit range errors', async () => {
  const { project } = fixture(), file = join(project, 'scan.pdf'); writeFileSync(file, scanPdf())
  expect(await readDocument(file, { inspect: true }, signal())).toMatchObject({ format: 'pdf', page_count: 2, read: false })
  const result = await readDocument(file, { start: 2, end: 2, render: true }, signal())
  expect(result.pages).toHaveLength(1); expect(result.pages[0]).toMatchObject({ page: 2, text: '', image: { data: expect.stringMatching(/^iVBOR/) } })
  await expect(readDocument(file, { start: 1, end: 3 }, signal())).rejects.toThrow('budget_exhausted')
  const abort = new AbortController(); abort.abort()
  await expect(readDocument(file, { start: 1, end: 1 }, abort.signal)).rejects.toThrow()
})
it.each(['agents', 'dsh'] as const)('keeps %s master tools readonly and grants only the exact input file', async surface => {
  const { directory, project } = fixture(), input = join(directory, 'input.txt'), sibling = join(directory, 'private.txt')
  writeFileSync(input, 'Strength=0'); writeFileSync(sibling, 'private')
  const scope = { ...session(project), read_paths: [input] }
  const tools = await (surface === 'agents' ? AgentsTools : HarnessTools).create(scope, signal()); cleanup.push(() => tools.close())
  expect(tools.schemas().map(tool => tool.name)).not.toEqual(expect.arrayContaining(['write', 'edit']))
  expect(tools.schemas().map(tool => tool.name)).not.toContain('pwsh')
  expect(JSON.stringify(await tools.execute('read-input', 'read', { file_path: input }))).toContain('Strength=0')
  expect(await tools.execute('read-other', 'read', { file_path: sibling })).toMatchObject({ isError: true })
  expect(await tools.execute('write-input', 'write', { file_path: input, content: 'changed' })).toMatchObject({ isError: true })
})
it('waits for a guarded input before exposing a requested path in a text session', async () => {
  const { project } = fixture(), h = clusterHost(); cleanup.push(() => h.close())
  const files = h.store.cluster.attachments
  const id = h.engine.createTaskGroup({ title: '原件', goal: '读', project_id: 'fixture-project' },
    { actor: 'local-owner', idempotency_key: crypto.randomUUID() }).task.id
  const ref = await files.receive('data.txt', (async function* () { yield Buffer.from('x=0') })(), 'local-owner', crypto.randomUUID())
  files.bind([ref.id], id, 'local-owner')
  const original = files.nativePath(ref.id, id, 'local-owner')
  let calls = 0
  const adapter = attachmentReasoner(h.store, id, 'local-owner', 'original-text', {
    async run(_role, input, schema, _signal, _config, bound) {
      expect(schema.type).toBe('string')
      if (++calls === 1) {
        expect(input).not.toContain('data.txt')
        const receipt = await bound!.host_tools!.execute('agents_read_attachments', { attachment_ids: [ref.id] }, 'read', 'one')
        expect(receipt).toMatchObject({ state: 'submitted', content_available: false })
        expect(receipt).not.toHaveProperty('path')
      } else {
        expect(bound!.read_paths).toContain(original)
        if (process.platform === 'win32') expect(() => writeFileSync(original, 'must be denied')).toThrow()
      }
      return { thread_id: 'one', turn_id: String(calls), output: calls === 1 ? '等待原件' : '已收到原件路径。' }
    },
  })
  const result = await adapter.run('orchestrator', '{}', { type: 'string' }, signal(),
    { agent: { runtime: 'codex_app_server' }, attachments: [], output_mode: 'text' } as any, session(project))
  expect(calls).toBe(2)
  expect(result.output).toBe('已收到原件路径。')
})

it('hands a large original to native tools without extraction and sends only three fresh small images once', async () => {
  const { project } = fixture(), h = clusterHost(); cleanup.push(() => h.close())
  const task = h.engine.createTaskGroup({ title: '路径原件', goal: '按需读取', project_id: 'fixture-project' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const files = h.store.cluster.attachments, big = await files.receive('big.bin', (async function* () { yield Buffer.alloc(9 * 1024 * 1024, 65) })(), 'local-owner', crypto.randomUUID())
  const image = createCanvas(4, 4).toBuffer('image/png'), refs = [big]
  for (let i = 0; i < 4; i++) refs.push(await files.receive('image.png', (async function* () { yield image })(), 'local-owner', crypto.randomUUID()))
  files.bind(refs.map(file => file.id), task.task.id, 'local-owner')
  const run = vi.fn(async (...args: any[]) => {
    if (process.platform === 'win32') expect(() => writeFileSync(args[5].read_paths[0], 'must be denied')).toThrow()
    return { thread_id: 'native', turn_id: 'turn', output: { response: { reply: 'path received' } } }
  })
  const adapter = attachmentReasoner(h.store, task.task.id, 'local-owner', 'same-input', { run })
  const config = { agent: { runtime: 'codex_app_server' }, attachments: files.selected(refs.map(file => file.id), task.task.id, 'local-owner') } as any
  await adapter.run('orchestrator', '{}', { type: 'object', properties: { reply: { type: 'string' } } }, signal(), config, session(project))
  const first = (run.mock.calls as any)[0]
  expect(first[4].attachments).toHaveLength(3); expect(first[5].read_paths).toHaveLength(5)
  expect(JSON.parse(first[1]).native_file_context.files[0].path).toBe(files.nativePath(big.id, task.task.id, 'local-owner'))
  await adapter.run('orchestrator', '{}', {}, signal(), config, session(project))
  expect((run.mock.calls as any)[1][4].attachments).toEqual([])
  writeFileSync(files.nativePath(big.id, task.task.id, 'local-owner'), 'unlocked after turn')
}, 30000)
it('sends only selected PDF page images to an API and keeps base64 out of tool records', async () => {
  const { project } = fixture(); writeFileSync(join(project, 'scan.pdf'), scanPdf())
  let calls = 0
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const request = JSON.parse(Buffer.concat(chunks).toString())
    res.setHeader('content-type', 'application/json')
    if (++calls === 1) res.end(JSON.stringify({ id: 'page-tool', choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'read-page', type: 'function', function: { name: 'document_read', arguments: JSON.stringify({ file_path: 'scan.pdf', start: 2, end: 2, render: true }) } }] } }] }))
    else {
      const tool = request.messages.find((item: any) => item.role === 'tool'), images = request.messages.at(-1).content
      expect(tool.content).not.toContain('iVBOR'); expect(images.filter((item: any) => item.type === 'image_url')).toHaveLength(1)
      expect(images[0].text).toContain('第2页')
      res.end(JSON.stringify({ id: 'page-answer', choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"reply":"selected page received"}' } }] }))
    }
  })
  const port = await listenForFetch(server); cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())) })
  const scope = session(project), config = { runtime: { version: 0, path: `http://127.0.0.1:${port}`, model: 'fixture', api_key_env: '' },
    agent: { id: 'orchestrator', version: 0, runtime: 'local_api', role: 'orchestrator', name: 'Master', enabled: true, description: '', model: 'fixture', agent_md: '', skills: [], prompts: [] } } as any
  const result = await new ProviderReasoner({ apiKey: () => undefined }).run('orchestrator', 'Read selected PDF page.', { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'], additionalProperties: false }, signal(), config, scope)
    .catch(error => { throw new Error(JSON.stringify({ calls, events: (scope.event as any).mock.calls }), { cause: error }) })
  expect(result.output).toEqual({ reply: 'selected page received' }); expect(JSON.stringify((scope.event as any).mock.calls)).not.toContain('iVBOR')
}, 20000)
it('lets task discussion read a project and search without changing its pending plan or grant', async () => {
  const { project } = fixture(); writeFileSync(join(project, 'README.md'), 'Strength=0')
  let calls = 0
  vi.spyOn(PlanningWeb.prototype, 'execute').mockResolvedValue({ sources: [{ title: 'public', url: 'https://example.com' }] })
  const model: Reasoner = { run: async (_role, input, _schema, _signal, _config, scope) => {
    expect(scope).toMatchObject({ purpose: 'master_readonly', read_only: true, network_access: true })
    const data = JSON.parse(input)
    if (++calls === 1) return { thread_id: 'discussion', turn_id: '1', output: { response: { action: 'project_read', path: 'README.md', start_line: 1, lines: 10 } } }
    if (calls === 2) { expect(JSON.stringify(data.inspection_results)).toContain('Strength=0'); return { thread_id: 'discussion', turn_id: '2', output: { response: { action: 'planning_web_search', query: 'public source' } } } }
    return { thread_id: 'discussion', turn_id: '3', output: { response: { reply: '已读取资料，计划保持待确认。', forward: null, control: null } } }
  } }
  const h = clusterHost(model); cleanup.push(() => h.close())
  textFileApi(h.store, model)
  h.store.cluster.projects.save({ ...h.store.cluster.projects.get('fixture-project')!, working_directory: project })
  let task = h.engine.createTaskGroup({ title: '讨论', goal: '查看', project_id: 'fixture-project' }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  task = h.engine.saveTaskPlan(task.task.id, { expected_version: task.task.version, steps: [{ id: 'one', role: 'analyst', title: '核对', acceptance: '证据', depends_on: [] }] }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
  const planId = task.task.plan_id, hash = task.plan!.hash
  const response = await h.request('POST', `task-groups/${task.task.id}/messages`, { text: '先查看资料并搜索，回答现状，不调整计划' }, { 'idempotency-key': 'inspect' })
  await vi.waitFor(() => expect(h.store.cluster.events.recent(task.task.id).some(event => event.type === 'conversation.replied' && event.data.id === response.body.id)).toBe(true), { timeout: 15000 })
  const current = h.engine.taskGroup(task.task.id, 'local-owner')
  expect(current.task.plan_id).toBe(planId); expect(current.plan!.hash).toBe(hash); expect(current.grant).toBeUndefined(); expect(current.approvals).toEqual([]); expect(calls).toBe(3)
}, 20000)
