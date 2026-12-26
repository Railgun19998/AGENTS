import { expect, it } from 'vitest'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import { decideDelivery, deliveryIdentity, deliveryHost } from './fixtures/task-delivery.ts'

it.each(['resume','missing','timeout','login','mismatch','ambiguous','tool','revoked','old id'])(
  'keeps the exact work attempt and gates delivery for %s', async kind => {
  const attempts: string[] = [], inputs: string[] = [], checked: string[] = []
  const marker = 'prior-report-must-never-reappear'
  const h = deliveryHost({ async run(role, input, _schema, _signal, _config, session) {
    const ctx = JSON.parse(input), path = join(session!.directory, 'app.txt')
    const reply = (thread_id: string, summary: string, delivery: unknown) => {
      const turn_id = crypto.randomUUID()
      session!.event('session.started', { thread_id })
      session!.event('session.turn', { thread_id, turn_id })
      return { thread_id, turn_id, output: { state: 'ready', summary, delivery } }
    }
    if (role === 'executor') {
      attempts.push(ctx.worker_authorization.assignment_id)
      inputs.push(input)
      session!.submission?.('starting')
      if (attempts.length === 2) {
        if (session!.resumed_thread !== 'android') throw new Error('did not resume')
        if (kind === 'timeout') throw new Error('ETIMEDOUT')
        if (kind === 'login') throw new Error('401 unauthorized')
        if (kind === 'mismatch') return reply('alien', 'bad', { files: [] })
        if (kind === 'ambiguous') session!.submission?.('sending')
        if (kind === 'tool') session!.event('native.tool', { call_id: 'x', name: 'command', status: 'started' })
        if (kind === 'revoked') h.store.cluster.grants.revoke(ctx.worker_authorization.grant_id, new Date().toISOString())
        if (kind !== 'resume') throw new NativeSessionUnavailable('android')
      }
      if (attempts.length > 2 && session!.resumed_thread !== undefined) throw new Error('stale thread')
      if (kind === 'old id' && attempts.length === 3) return reply('android', 'bad', { files: [] })
      writeFileSync(path, attempts.length === 1 ? 'bug' : 'fixed')
      return reply(attempts.length > 2 ? 'replacement' : 'android', attempts.length === 1 ? marker : 'repaired',
        { files: [{ path: 'app.txt', name: 'Android' }] })
    }
    const artifact = ctx.delivery_candidates[0], data = readFileSync(path, 'utf8')
    checked.push(data)
    return reply('review', 'checked', { files: [], checks: [{ artifact_id: artifact.id, sha256: artifact.sha256,
      status: data === 'bug' ? 'failed' : 'passed', evidence: data === 'bug' ? 'login failed on emulator' : 'login passed',
      method: 'read app.txt', ...(data === 'fixed' ? { resolution: 'login now succeeds' } : {}) }] })
  } })
  try {
    const start = h.prepare([
      { id: 'app', title: 'Android', role: 'executor', depends_on: [], acceptance: 'login', write_paths: ['app.txt'], output_files: ['app.txt'] },
      { id: 'check', title: '独立验证', role: 'verifier', depends_on: ['app'], acceptance: 'login' },
    ])
    h.effects.start()
    await h.effects.idle()
    expect(checked).toEqual(['bug'])
    h.engine.reworkSteps(start.task.id, ['app', 'check'].map(step_id => ({ step_id, instruction: 'login failed on emulator' })), deliveryIdentity())
    await h.effects.idle()
    const end = kind === 'resume' || kind === 'missing' ? decideDelivery(h, start.task.id) : h.engine.taskGroup(start.task.id, 'local-owner'), diagnostic = end.task.blocker
    const ticket = h.store.tickets.get(start.task.ticket_ids[0]!)!, last = ticket.assignments.at(-1)!
    expect(attempts, diagnostic).toHaveLength(kind === 'missing' || kind === 'old id' ? 3 : 2)
    expect(ticket.assignments).toHaveLength(2)
    expect(new Set(attempts).size).toBe(2)
    expect(end.task.automation![start.plan!.hash]!.reworks).toBe(1)
    expect(inputs[1]).toContain('login failed on emulator')
    expect(inputs[1]).not.toContain(marker)
    if (kind === 'missing') {
      expect(inputs[2]).not.toMatch(/prior-report|previous_summary|previous_report|recovery_context|plan_projection|require_resume|worker\.report|"memory"|原生历史/)
      expect(inputs[2]).toContain('login failed on emulator')
      expect(JSON.parse(inputs[2]!)).toMatchObject({ approved_scope: { tools: ['native'] }, file_writes: ['app.txt'],
        worker_authorization: { grant_id: start.task.grant_id, ticket_id: ticket.id, assignment_id: last.id } })
      expect(last.native).toMatchObject({ resumption: 'fresh', thread_id: 'replacement', switched: { from: 'android' } })
    }
    if (kind === 'resume' || kind === 'missing') {
      expect(checked, diagnostic).toEqual(['bug', 'fixed'])
      expect(end.task.stage, diagnostic).toBe('completed')
      expect(end.delivery!.manifest!.verification).toBe('reported')
    } else {
      expect(checked).toEqual(['bug'])
      expect(end.delivery?.manifest).toBeUndefined()
      expect(end.task.stage).not.toBe('completed')
    }
  } finally { await h.close() }
}, 12000)
