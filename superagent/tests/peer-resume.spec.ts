import { afterEach, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { readExecutionRecords } from '../src/cluster/execution-records.ts'

// Exercise the resume RPC on real stdio without an account or network.
const server = `
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const mode = process.argv[2]
const send = msg => console.log(JSON.stringify(msg))
createInterface({ input: process.stdin }).on('line', line => {
  appendFileSync('requests', line + '\\n')
  const { id, method, params } = JSON.parse(line)
  const unsupported = { code: -32601, message: 'Method not found' }
  if (method === 'initialize') send({ id, result: {} })
  if (method === 'config/read') send({ id, result: { config: { mcp_servers: { tools: {} }, plugins: { example: {} } } } })
  if (method === 'thread/resume') {
    if (mode === 'missing') return send({ id, error: { code: -32602, message: 'thread not found: origin' } })
    if (mode === 'unsupported') return send({ id, error: unsupported })
    if (mode === 'denied') return send({ id, error: { ...unsupported, data: { reason: 'denied' } } })
    if (mode === 'other') return send({ id, error: { code: -32602, message: 'thread not found: different' } })
    const thread = { id: mode === 'wrong' ? 'other' : 'origin' }
    send({ id, result: { thread, cwd: params.cwd, model: 'approved',
      approvalsReviewer: 'user', approvalPolicy: mode === 'approval' ? 'never' : 'on-request',
      sandbox: { type: mode === 'readonly' ? 'readOnly' : 'workspaceWrite', networkAccess: false } } })
  }
  if (method === 'turn/start') {
    if (mode === 'late') return send({ id, error: unsupported })
    send({ id, result: { turn: { id: 'answer' } } })
    send({ method: 'thread/tokenUsage/updated', params: { threadId: 'origin', turnId: 'answer',
      tokenUsage: { total: { inputTokens: 1000, outputTokens: 30 } } } })
    send({ method: 'turn/completed', params: { threadId: 'origin', turn: { id: mode === 'mismatch' ? 'other' : 'answer',
      status: 'completed', items: [mode === 'tool' ? { type: 'commandExecution' } : {
        id: 'msg', type: 'agentMessage', phase: 'final_answer', text: JSON.stringify({ answer: 'build/app.apk' }) }] } } })
  }
})
`
const directories: string[] = []
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }) })
const config: ReasoningConfiguration = {
  agent: { id: 'maker', name: '作者', version: 1, role: 'executor', description: '', enabled: true,
    runtime: 'codex_app_server', agent_md: '', model: 'approved', prompts: [], skills: [] },
  runtime: { version: 1, path: process.execPath, model: '', api_key_env: '' },
}
function run(mode: string, options: Partial<ReasoningConfiguration> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'peer-resume-'))
  directories.push(directory)
  const file = join(directory, 'requests')
  writeFileSync(join(directory, 'server.mjs'), server)
  const adapter = new CodexReasoner({ prefix: ['server.mjs', mode], directory, timeout_ms: 5000 })
  const usage: unknown[] = []
  const result = adapter.run('executor', 'Where is the APK?', {}, new AbortController().signal,
    { ...config, ...options, on_token_usage: row => usage.push(row) },
    { directory, network_access: false, permission_mode: 'ask', read_only: false,
      resumed_thread: 'origin', peer_answer: true, event() {}, request: async () => ({ decision: 'decline' }) })
  const requests = () => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
  return { result, requests, usage }
}

it('checks the original approval when resuming and narrows just the answer turn to offline read-only, preserving usage', async () => {
  const { result, requests, usage } = run('ok')
  await expect(result).resolves.toEqual({ output: { answer: 'build/app.apk' }, thread_id: 'origin', turn_id: 'answer' })
  const sent = requests()
  expect(sent.map(m => m.method)).toEqual(['initialize', 'initialized', 'config/read', 'thread/resume', 'turn/start'])
  expect(sent[3].params).toMatchObject({ threadId: 'origin', sandbox: 'workspace-write', approvalPolicy: 'on-request' })
  expect(sent[4].params).toMatchObject({ threadId: 'origin', approvalPolicy: 'never',
    sandboxPolicy: { type: 'readOnly', networkAccess: false } })
  expect(usage).toEqual([expect.objectContaining({ id: 'origin', resumed: true, kind: 'counter' })])
})

it.each(['missing', 'unsupported'])('only explicit %s attests unavailable', async mode => {
  const { result, requests } = run(mode)
  await expect(result).rejects.toBeInstanceOf(NativeSessionUnavailable)
  expect(requests().at(-1).method).toBe('thread/resume')
})

it.each(['denied', 'other', 'wrong', 'approval', 'readonly', 'late', 'tool'])('does not replay or create a branch for %s', async mode => {
  const { result, requests } = run(mode)
  const error = await result.catch(error => error)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(NativeSessionUnavailable)
  expect(requests().some(r => ['thread/start', 'thread/fork'].includes(r.method))).toBe(false)
  expect(requests().filter(r => r.method === 'turn/start')).toHaveLength(['late', 'tool'].includes(mode) ? 1 : 0)
})

it.each(['twice', 'memory boundary', 'old binding conflict', 'second conflict', 'changed agent', 'changed scope',
  'broken lineage', 'missing delivery', 'pending answer', 'revoke during answer'])(
  'uses the new approval for a delivered, retained worker and rechecks its original receipt (%s)', async mode => {
    const answers: unknown[] = [], notes: string[] = []
    let editing = false, questions = 0, key = '', shipping = '', task = ''
    const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
      const data = JSON.parse(input)
      const reply = (thread_id: string, output: unknown) => {
        const turn_id = crypto.randomUUID()
        session!.event('session.started', { thread_id })
        session!.event('session.turn', { thread_id, turn_id })
        return { thread_id, turn_id, output }
      }
      if (data.peer_question) {
        answers.push({ thread: session!.resumed_thread, auth: data.worker_authorization, effective: data.memory?.effective_plan })
        const response = reply('shipping-thread', { answer: '答疑结果' + answers.length })
        if (mode === 'revoke during answer') h.store.cluster.grants.revoke(h.store.cluster.groups.get(task)!.grant_id!, new Date().toISOString())
        return response
      }
      if (role === 'executor') return reply('shipping-thread', { state: 'ready', summary: '运费规则' })
      if (editing) {
        if (data.peer_note) notes.push(data.peer_note)
        if (questions < (mode === 'twice' || mode === 'second conflict' ? 2 : 1)) {
          if (mode === 'old binding conflict' || mode === 'second conflict' && questions === 1)
            h.store.set(key, { ...h.store.get<object>(key), assignment_id: 'other' })
          if (mode === 'changed agent') {
            const ticket = h.store.tickets.get(shipping)!
            ticket.assignments[0]!.native!.configuration_hash = 'other'
            h.store.tickets.save(ticket)
          }
          if (mode === 'broken lineage') {
            const group = h.store.cluster.groups.get(task)!
            group.continuity![shipping]!.plan_hash = 'unrelated'
            h.store.cluster.groups.save(group)
          }
          if (mode === 'missing delivery') {
            const state = h.store.cluster.deliveries.get(task)!
            delete state.previous_manifests
            h.store.cluster.deliveries.save(task, state)
          }
          if (mode === 'pending answer') {
            const previous = h.store.tickets.get(shipping)!.assignments[0]!
            h.store.set('native-peer-pending:' + previous.id, { thread: 'shipping-thread', question_id: 'lost' })
          }
          return reply('verify-new', { message: '@shipping 运费规则第' + ++questions + '项是什么？' })
        }
      }
      const file = data.delivery_candidates[0]
      return reply(editing ? 'verify-new' : 'verify-old', { state: 'ready', summary: '核对完成',
        delivery: { files: [], checks: [{ artifact_id: file.id, sha256: file.sha256, status: 'passed', method: 'read', evidence: '核对报告' }] } })
    } })
    try {
      const verify = { id: 'verify', role: 'verifier', title: '验收', acceptance: '运费', depends_on: ['shipping'], write_paths: [] }
      const initial = h.prepare([{ id: 'shipping', role: 'executor', title: '运费', acceptance: '运费', depends_on: [], write_paths: [] }, verify])
      task = initial.task.id
      shipping = initial.task.ticket_ids[0]!
      if (mode === 'memory boundary') h.store.cluster.groups.save({ ...h.store.cluster.groups.get(task)!, memory_boundary: 0 })
      h.effects.start()
      await h.effects.idle()
      const done = decideDelivery(h, task)
      const original = h.store.tickets.get(shipping)!.assignments[0]!
      expect(h.store.cluster.grants.get(initial.grant!.id)!.revoked_at).toBeTruthy()
      key = h.store.keys('cluster-runtime-session:' + task + ':worker:executor:shipping:')[0]!
      expect(h.store.get(key)).toMatchObject({ thread_id: 'shipping-thread', completed: true, assignment_id: original.id })
      const draft = h.engine.saveTaskPlan(task, { expected_version: done.task.version,
        steps: [{ ...verify, acceptance: '增加边界场景' }],
        revision_request: { base_hash: initial.plan!.hash, reason: '补验运费', links: [],
          actions: [{ step_id: 'verify', action: 'reverify', session: 'new', reason: '独立验证新增场景' }] },
        ...mode === 'changed scope' ? { execution: { runtime: 'agent_profiles', working_directory: h.directory,
          tools: ['native'], network_access: false, external_data: '仅合成验收内容', max_workers: 1 } } : {} }, deliveryIdentity())
      editing = true
      const active = h.engine.approveTaskStage(task, { expected_version: draft.task.version, stage: 'plan', decision: 'approve',
        target_hash: draft.pending_plan!.hash, execution_hash: draft.pending_envelope!.hash }, deliveryIdentity())
      await h.effects.idle()
      expect(active.task.continuity?.[shipping]?.grant_id).toBe(active.grant!.id)
      expect(questions).toBeGreaterThan(0)
      expect(answers).toHaveLength(mode === 'twice' ? 2 : ['revoke during answer', 'second conflict', 'memory boundary'].includes(mode) ? 1 : 0)
      for (const answer of answers) expect(answer).toMatchObject({ thread: 'shipping-thread', auth: {
        ticket_id: shipping, assignment_id: original.id, grant_id: active.grant!.id, plan_hash: active.plan!.hash, envelope_hash: active.envelope!.hash } })
      const replies = h.store.cluster.events.list(0, task, 1000).filter(e => e.type === 'collaboration.peer_reply')
      expect(replies).toHaveLength(mode === 'twice' ? 2 : ['second conflict', 'memory boundary'].includes(mode) ? 1 : 0)
      if (mode === 'memory boundary') expect(answers[0]).toMatchObject({ effective: active.plan!.hash })
      if (mode === 'twice') {
        expect(notes).toEqual([expect.stringContaining('答疑结果1'), expect.stringContaining('答疑结果2')])
        const audits = h.store.cluster.events.list(0, task, 1000).filter(e => e.type === 'native.peer_audit')
        expect(audits).toHaveLength(2)
        for (const verifier of [true, false]) {
          const items = readExecutionRecords(h.store, task, active.task.owner, { action: 'read_execution_records',
            kind: 'peers', revision: active.plan!.revision, ticket_id: shipping }, [], verifier).items as Record<string, unknown>[]
          const answers = items.filter(item => item.type === 'collaboration.peer_reply')
          expect(answers).toMatchObject(audits.map(({ seq, data }) => ({
            revision: active.plan!.revision, execution_revision: 1, audit_seq: seq, question_id: data.question_id,
            thread_id: 'shipping-thread', original_turn_id: original.native!.turn_id, turn_id: data.turn_id,
            resumption: 'confirmed', session_action: 'unknown', process_state: 'unknown',
          })))
          expect(new Set(answers.map(a => a.turn_id)).size).toBe(2)
          expect(JSON.stringify(items)).not.toMatch(/答疑结果|process_instance|exit_confirmed/)
        }
      }
      expect(h.store.tickets.get(shipping)!.assignments[0]!.native!.execution).toEqual(original.native!.execution)
      expect(h.store.cluster.grants.get(initial.grant!.id)!.revoked_at).toBeTruthy()
    } finally { await h.close() }
  })
