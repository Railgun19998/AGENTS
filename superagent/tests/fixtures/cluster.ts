/** Real SQLite + Engine + HTTP boundary, with no provider, socket or DSH setup dependencies. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Engine } from '../../src/core/engine.ts'
import { Store } from '../../src/app/store.ts'
import { clusterRoutes } from '../../src/app/cluster-http.ts'
import { managementHandler } from '../../src/app/http.ts'
import { Orchestrator } from '../../src/cluster/orchestrator.ts'
import type { Reasoner } from '../../src/executor/adapters/codex-reasoner.ts'

export function clusterHost(reasoner: Reasoner = { run: async (role, text) => ({ thread_id: `test-${role}`, turn_id: 'test-turn', output: role === 'orchestrator'
  ? JSON.parse(text).purpose === 'task_message' ? { reply: '总控已阅读执行记录。', forward: null }
    : JSON.parse(text).mode === 'plan' ? { title: '总控生成的任务', steps: [{ id: 'one', role: 'analyst', title: '检查接口', acceptance: '保存证据', depends_on: [] }] }
    : { title: '总控生成的任务', reply: '你好，已收到你的消息。' }
  : { role, reply: 'ready' } }) }, seedProject = true) {
  const directory = mkdtempSync(join(tmpdir(), 'cluster-http-')), store = new Store(join(directory, 'state.sqlite'))
  if (seedProject) store.cluster.projects.add({ id: 'fixture-project', name: '测试项目', owner: 'local-owner', created_at: new Date().toISOString() })
  const unavailable = () => { throw new Error('No runtime should execute in this fixture') }
  const engine = new Engine({ repo: store, policy: () => ({ version: 'local', paused: true, evalTimeoutMs: 1000,
    gate: () => ({ admissible: false, reason: 'local' }), revalidate: () => false, admitsInferred: () => false }),
    scope: { scope: () => ({ listened: false, reason: 'local' }) }, assessor: { request: unavailable },
    executor: { start: unavailable, deliver: unavailable, stop: unavailable }, outbox: { send: unavailable, status: () => undefined, withdraw: unavailable } })
  const orchestrator = new Orchestrator(store, engine, reasoner)
  const handler = managementHandler(clusterRoutes(store, engine, orchestrator), 4178)
  return { store, engine, orchestrator, close: () => { orchestrator.close(); store.close(); rmSync(directory, { recursive: true, force: true }) },
    async request(method: string, path: string, body?: unknown, headers: Record<string, string | undefined> = {}) {
      let status = 0, result = ''
      const req = { method, url: path.startsWith('/') ? path : `/orchestrator/api/${path}`,
        headers: { host: '127.0.0.1:4178', 'x-orchestrator-request': '1', ...headers },
        async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) } }
      await handler(req as unknown as IncomingMessage, { writeHead: (code: number) => { status = code }, end: (value: string) => { result = value } } as ServerResponse)
      return { status, body: JSON.parse(result) as Record<string, any> }
    } }
}
