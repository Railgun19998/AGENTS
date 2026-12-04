import { afterEach, expect, it } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { IncomingMessage } from 'node:http'
import { clusterHost } from './fixtures/cluster.ts'
import { linkedFile } from '../src/cluster/file-links.ts'
import { managementHandler } from '../src/app/http.ts'
import { clusterRoutes } from '../src/app/cluster-http.ts'
import { captureResponse } from './fixtures/http-response.ts'

const clean: (() => void)[] = []
afterEach(() => clean.splice(0).reverse().forEach(close => close()))
function setup() {
  const h = clusterHost(); clean.push(h.close)
  const project = h.store.cluster.projects.get('fixture-project')!
  project.working_directory = join(h.store.path, '..', 'files'); mkdirSync(project.working_directory)
  h.store.cluster.projects.save(project)
  const group = h.engine.createTaskGroup({ title: '文件链接', goal: '查看文件', project_id: project.id }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() }).task
  const name = '报告 (终稿).md', text = '# 实验结果\nStrength=0\n未测试=null'
  const path = join(project.working_directory, name); writeFileSync(path, text)
  return { ...h, project, group, path, text }
}
it('serves the actual linked file without registering or changing delivery evidence, and reports moved files', () => {
  const h = setup(), keys = h.store.keys('visual-artifact:')
  const response = linkedFile(h.store, h.group.id, 'local-owner', pathToFileURL(h.path).href)
  expect(response.data.toString()).toBe(h.text)
  expect(response.headers['content-type']).toBe('text/plain; charset=utf-8')
  expect(response.headers['content-disposition']).toContain('inline;')
  expect(response.headers['content-security-policy']).toContain("connect-src 'none'")
  expect(h.store.keys('visual-artifact:')).toEqual(keys)
  expect(() => linkedFile(h.store, h.group.id, 'local-owner', join(h.project.working_directory!, 'missing.md'))).toThrow('不存在或已移动')
  writeFileSync(join(h.project.working_directory!, 'slides.pptx'), 'PPT bytes')
  const ppt = linkedFile(h.store, h.group.id, 'local-owner', join(h.project.working_directory!, 'slides.pptx'))
  expect(ppt.headers['content-disposition']).toContain('attachment;'); expect(ppt.data.toString()).toBe('PPT bytes')
})
it('rejects other owners, missing scopes, traversal, credentials, remote file URLs and container paths', () => {
  const h = setup()
  expect(() => linkedFile(h.store, h.group.id, 'other-owner', h.path)).toThrow('当前对话')
  expect(() => linkedFile(h.store, 'missing', 'local-owner', h.path)).toThrow('当前对话')
  writeFileSync(join(h.project.working_directory!, '.env'), 'secret')
  for (const path of ['../state.sqlite', join(h.project.working_directory!, '.env'), 'file://server/share/secret.md']) {
    expect(() => linkedFile(h.store, h.group.id, 'local-owner', path)).toThrow('文件无法读取')
  }
  h.project.environment = { kind: 'docker', executable: 'docker', container_id: 'test', directory: '/work' }; h.store.cluster.projects.save(h.project)
  expect(() => linkedFile(h.store, h.group.id, 'local-owner', h.path)).toThrow('不能读取此本机文件')
})
it('supports project chats and linked task conversations, without granting unassigned chats a directory', () => {
  const h = setup(), id = crypto.randomUUID(), at = new Date().toISOString()
  const chat = { id, owner: 'local-owner', title: '聊天', project_id: h.project.id, created_at: at, updated_at: at, next_seq: 0 }
  h.store.set('master-chat:' + id, chat)
  expect(linkedFile(h.store, id, chat.owner, h.path).data.toString()).toBe(h.text)
  h.store.set('master-chat:' + id, { ...chat, task_id: h.group.id })
  expect(linkedFile(h.store, id, chat.owner, h.path).data.toString()).toBe(h.text)
  h.store.set('master-chat:' + id, { ...chat, project_id: undefined })
  expect(() => linkedFile(h.store, id, chat.owner, h.path)).toThrow('没有可读取的项目目录')
})
it('keeps a task link in its frozen execution directory after the project directory changes', () => {
  const h = setup(), root = h.project.working_directory!
  const envelope = { id: crypto.randomUUID(), task_group_id: h.group.id, plan_hash: 'plan', hash: 'scope', created_at: new Date().toISOString(),
    runtime: 'codex_app_server' as const, working_directory: root, tools: [], external_data: '', max_workers: 1 }
  h.store.cluster.envelopes.add(envelope); h.group.envelope_id = envelope.id; h.store.cluster.groups.save(h.group)
  h.project.working_directory = join(root, 'other'); mkdirSync(h.project.working_directory); h.store.cluster.projects.save(h.project)
  expect(linkedFile(h.store, h.group.id, 'local-owner', h.path).data.toString()).toBe(h.text)
})
it('accepts a real same-origin hyperlink navigation and rejects cross-site or forged-host requests', async () => {
  const h = setup(), handler = managementHandler(clusterRoutes(h.store, h.engine, h.orchestrator), 4178)
  const url = '/orchestrator/api/file-links/preview?' + new URLSearchParams({ scope_id: h.group.id, path: pathToFileURL(h.path).href })
  async function request(headers: Record<string, string>) {
    const capture = captureResponse()
    await handler({ method: 'GET', url, headers: { host: '127.0.0.1:4178', ...headers } } as IncomingMessage,
      capture.response)
    const result = capture.result(); return { status: result.status, data: result.content.toString() }
  }
  expect((await request({})).status).toBe(403)
  expect((await request({ 'sec-fetch-site': 'cross-site' })).status).toBe(403)
  expect((await request({ 'sec-fetch-site': 'same-origin', host: 'attacker.test' })).status).toBe(403)
  expect(await request({ 'sec-fetch-site': 'same-origin' })).toEqual({ status: 200, data: h.text })
})
