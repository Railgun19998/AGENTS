/** Real dispatcher and API adapter, with an isolated database and a scripted loopback model. */
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import { listenForFetch } from './fixtures/http-listener.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

const query = { response: { action: 'list_task_members' } }
const ready = { response: { state: 'ready', summary: '已核对约定' } }
const read = { name: 'read', arguments: JSON.stringify({ file_path: 'contract.txt' }) }

it.each(['ask', 'no-tool', 'correction', 'pending'])('handles member discovery in a formal API worker (%s)', async scenario => {
  const script = scenario === 'ask'
    ? [read, ready, read, query, '@producer 空列表返回什么？', { answer: '返回空数组' }, ready]
    : scenario === 'pending' ? ['@caller 如何调用？', query, { response: { state: 'blocked', summary: '没有可联系的成员' } }]
    : scenario === 'correction' ? ['{', query] : [query, ready]
  const requests: { messages: { role: string; content: string }[] }[] = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    requests.push(JSON.parse(Buffer.concat(chunks).toString()))
    const index = requests.length - 1, value = script[index]
    if (!value) { response.writeHead(500); response.end(); return }
    const message = value === read
      ? { content: null, tool_calls: [{ id: 'read-' + index, type: 'function', function: read }] }
      : { content: typeof value === 'string' ? value : JSON.stringify(value) }
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ id: 'turn-' + index, choices: [{ finish_reason: value === read ? 'tool_calls' : 'stop',
      message: { role: 'assistant', ...message } }] }))
  })
  const host = deliveryHost(new ProviderReasoner({ apiKey: () => undefined }))
  try {
    const port = await listenForFetch(server)
    writeFileSync(join(host.directory, 'contract.txt'), 'API contract')
    const model = 'member-test'
    host.settings.saveRuntime('local_api', { expected_version: 0, path: 'http://127.0.0.1:' + port + '/v1', model, api_key_env: '' }, deliveryIdentity())
    const { id, version, ...profile } = host.settings.agents().find(agent => agent.id === 'executor')!
    host.settings.saveAgent(id, { ...profile, runtime: 'local_api', model, expected_version: version }, deliveryIdentity())
    const { task } = host.prepare([
      { id: 'producer', role: 'executor', title: '接口实现', acceptance: '核实契约', depends_on: [] },
      { id: 'caller', role: 'executor', title: '接口调用', acceptance: '核实空列表', depends_on: ['producer'] },
    ])
    host.effects.start()
    await host.effects.idle()
    const detail = host.engine.taskGroup(task.id, task.owner)
    const at = (i: number) => requests[i]!.messages.at(-1)!.content
    const events = detail.events.filter(event => event.type.startsWith('collaboration.peer_'))
    expect(requests[0]!.messages[0]!.content).toContain('list_task_members')
    expect(JSON.parse(at(0))).not.toHaveProperty('task_members')
    expect(requests.length, detail.task.blocker).toBe(script.length)
    if (scenario === 'pending') {
      expect(at(1)).toContain('当前不可联系')
      expect(JSON.parse(at(2)).task_members[1]).toMatchObject({ step_id: 'caller', state: 'pending', contactable: false })
      expect(events).toHaveLength(0)
      return
    }
    if (scenario === 'correction') {
      expect(at(1)).toContain('output_format_correction')
      expect(detail.task.blocker).toContain('格式纠正不能发起成员查询')
      expect(events).toHaveLength(0)
      return
    }
    if (scenario === 'no-tool') {
      expect(JSON.parse(at(1)).task_members).toHaveLength(2)
      expect(detail.task.blocker).toContain('没有成功执行任何工具')
      expect(events).toHaveLength(0)
      return
    }
    expect(JSON.parse(at(4)).task_members).toMatchObject([
      { step_id: 'producer', contactable: true }, { step_id: 'caller', contactable: false },
    ])
    expect(requests[4]!.messages.filter(m => m.role === 'tool')).toEqual([
      expect.objectContaining({ content: expect.stringContaining('API contract') }),
    ])
    const keys = host.store.keys('cluster-runtime-session:' + task.id + ':worker:executor:caller:api:')
    expect(keys).toHaveLength(1)
    expect(JSON.stringify(host.store.get(keys[0]!))).not.toMatch(/task_members|API contract/)
    expect(JSON.parse(at(5)).peer_question).toContain('空列表返回什么')
    expect(requests[5]!.messages[0]!.content).not.toContain('list_task_members')
    expect(at(6)).toContain('返回空数组')
    expect(events).toMatchObject([
      { type: 'collaboration.peer_question', data: { step_id: 'caller', recipient_step_id: 'producer' } },
      { type: 'collaboration.peer_reply', data: { step_id: 'producer', recipient_step_id: 'caller' } },
    ])
    expect(host.store.tickets.get(task.ticket_ids[1]!)!.assignments.at(-1)?.report).toMatchObject({ state: 'ready' })
  } finally {
    server.closeAllConnections()
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    await host.close()
  }
})
