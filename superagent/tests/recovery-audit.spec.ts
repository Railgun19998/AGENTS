import { writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { observeTools } from '../src/executor/tool-audit.ts'

it.each(['summary-only', 'command-delta', 'file-delta', 'unmatched-turn', 'different-type', 'unmatched-id', 'partial', 'extra-path'])(
  'rejects uncorroborated Codex tool evidence (%s)', kind => {
    const tools = observeTools()
    const item = { type: 'fileChange', id: 'edit', status: 'completed', changes: [{ path: 'a.txt' }] }
    if (kind.endsWith('delta')) {
      tools.event(kind === 'command-delta' ? 'item/commandExecution/outputDelta' : 'item/fileChange/outputDelta',
        { itemId: 'orphan', turnId: 'turn', delta: 'output' })
    } else {
      if (kind !== 'summary-only') {
        tools.event('item/started', { item, turnId: 'turn' })
        if (kind !== 'partial') tools.event('item/completed', { item, turnId: 'turn' })
      }
      const summary = kind === 'summary-only' || kind === 'different-type' ? { ...item, type: 'commandExecution', name: 'Read' }
        : kind === 'extra-path' ? { ...item, changes: [{ path: 'b.txt' }] } : kind === 'unmatched-id' ? { ...item, id: 'other' } : item
      tools.event('turn/completed', { turn: { id: kind === 'unmatched-turn' ? 'foreign' : 'turn', status: 'failed', items: [summary] } })
    }
    expect(tools.finish({} as never, [], { scope_id: 'test', files: [], partial: false })).toMatchObject({ complete: false, unsafe: true })
  })

it('allows legacy empty summaries but never lets repeated metadata turn a command into a read', () => {
  const tools = observeTools(), files = { scope_id: 'test', files: [], partial: false }
  for (const items of [undefined, [], [{ type: 'agentMessage', text: 'done' }]])
    tools.event('turn/completed', { turn: { id: 'turn', items } })
  expect(tools.finish({} as never, [], files)).toMatchObject({ complete: true, unsafe: false })
  const item = { id: 'cmd', type: 'commandExecution', name: 'Read' }
  tools.event('item/started', { item, turnId: 'turn' })
  tools.event('item/commandExecution/outputDelta', { itemId: 'cmd', turnId: 'turn', delta: 'done' })
  tools.event('item/completed', { item, turnId: 'turn' })
  tools.event('turn/completed', { turn: { id: 'turn', items: [item] } })
  expect(tools.finish({} as never, [], files)).toMatchObject({ complete: true, unsafe: true, audit: { unknown: 1, readonly: 0 } })
})

it('does not pair an orphan approval with another finished write', async () => {
  const h = deliveryHost({ async run() { throw new Error('must not launch') } })
  try {
    const task = h.prepare(), tools = observeTools()
    const item = { id: 'a', type: 'fileChange', changes: [{ path: 'a.txt' }] }
    tools.event('item/started', { item })
    writeFileSync(join(h.directory, 'a.txt'), 'done')
    tools.event('item/completed', { item: { ...item, status: 'completed' } })
    tools.event('permission.requested', {})
    tools.event('tool.approval', { method: 'item/fileChange/requestApproval', itemId: 'b' })
    expect(tools.finish(task.envelope!, [h.directory], { scope_id: 'test', files: [], partial: false }).unsafe).toBe(true)
  } finally { await h.close() }
})

it.each(['local', 'changed', 'missing', 'unknown', 'out-of-scope', 'unpaired', 'wrong-type', 'failed-edit', 'repeat-id',
  'claude-read', 'acp-edit', 'acp-plan', 'document', 'external', 'command', 'pending'] as const)(
  'checks paired tool receipts and verifies actual bytes on timeout (%s)', async kind => {
    let calls = 0
    const h = deliveryHost({ async run(_, text, _schema, _signal, _config, session) {
      const thread_id = 'real-worker-thread', id = 'op'
      session!.event('session.started', { thread_id })
      session!.submission?.('accepted')
      if (++calls > 1) {
        expect(session!.resumed_thread).toBe(thread_id)
        if (kind === 'local' || kind === 'acp-edit') expect(JSON.parse(text).require_resume).toBe(true)
        return { thread_id, turn_id: 'recovered', output: { state: 'ready', summary: '已核对进度' } }
      }
      const event = (type: string, data: Record<string, unknown>) => session!.event(type, data)
      const path = kind === 'out-of-scope' ? 'other.txt' : 'result.txt'
      if (kind === 'claude-read') {
        event('native.tool', { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', id }] } })
        event('native.tool', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id }] } })
      } else if (kind === 'acp-plan' || kind === 'acp-edit') {
        const edit = kind === 'acp-edit'
        event('native.tool', { toolCallId: id, sessionUpdate: 'tool_call', name: edit ? 'edit_file' : 'update_steps',
          kind: edit ? 'edit' : 'think', rawInput: { TargetFile: path } })
        if (edit) writeFileSync(join(h.directory, path), 'existing')
        event('native.tool', { toolCallId: id, sessionUpdate: 'tool_call_update', status: 'completed' })
      } else if (kind === 'document' || kind === 'external' || kind === 'command' || kind === 'unknown') {
        const name = { document: 'document_read', external: 'http_post', command: 'run_command', unknown: 'other' }[kind]
        for (const status of ['started', 'completed']) event('native.tool', { call_id: id, name, status, arguments: { command: 'read_file' } })
      } else {
        const item = { id, type: 'fileChange', changes: [{ path, kind: { type: 'update' } }] }
        if (kind !== 'unpaired') event('item/started', { item })
        writeFileSync(join(h.directory, path), 'existing')
        if (kind !== 'pending') event('item/completed', { item: { ...item, type: kind === 'wrong-type' ? 'read' : 'fileChange',
          status: kind === 'failed-edit' ? 'failed' : 'completed' } })
        if (kind === 'local') event('turn/completed', { turn: { id: 'turn', items: [{ ...item, status: 'completed' }] } })
        if (kind === 'repeat-id') event('item/started', { item })
      }
      throw Object.assign(new Error('worker timeout'), { retryAfter: '0' })
    } })
    try {
      const start = h.prepare([{ id: 'job', title: '本地试验', depends_on: [], acceptance: '已核对文件', role: 'executor', write_paths: ['result.txt'] }])
      h.effects.start()
      await h.effects.idle()
      const ticket = start.task.ticket_ids[0]!, assignment = h.store.tickets.get(ticket)!.assignments[0]!.id
      const audit = () => h.dispatcher.recovery(assignment)
      if (kind === 'changed' || kind === 'missing') {
        expect(audit()?.side_effects).toBe('local_verifiable')
        const path = join(h.directory, 'result.txt')
        if (kind === 'changed') writeFileSync(path, 'edited')
        else unlinkSync(path)
      }
      const read = ['claude-read', 'acp-plan', 'document'].includes(kind), local = ['local', 'acp-edit'].includes(kind)
      expect(audit()?.side_effects).toBe(read ? 'none' : local ? 'local_verifiable' : 'external_or_unknown')
      const resume = h.engine.autoResumeStalled(start.task.id, [ticket], '核对后续接', deliveryIdentity())
      if (read || local) {
        await resume
        await h.effects.idle()
        expect(calls).toBe(2)
        expect(h.engine.taskGroup(start.task.id, 'local-owner').task.stage).toBe('completed')
      } else {
        await expect(resume).rejects.toMatchObject({ code: 'unsafe_replay' })
        expect(calls).toBe(1)
      }
    } finally { await h.close() }
  })
