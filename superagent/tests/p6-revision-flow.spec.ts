import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import type { PlanStep } from '../src/cluster/model.ts'
import type { DeliveryArtifact } from '../src/cluster/delivery-model.ts'

it('releases an unstarted P6 hold and continues all four workers after the host can verify the edit', async () => {
  const build = 'p6_integrate_build', edit = 'p6_repack_openmaic'
  const web = 'p6_verify_web', analysis = 'p6_p7_analysis', docs = 'p6_docs_finalize', audit = 'p6_final_audit'
  const affected = [web, analysis, docs, audit]
  const paths = ['openmaic.zip', 'manifest.json']
  const kept = ['site_audit', 'dev_engine', 'dev_android', 'dev_classroom', 'dev_intent', 'dev_weekly',
    'verify_server', 'verify_android'].map(s => 'p6_' + s)
  const inputs = (from_step: string) => paths.map(path => ({ path, from_step }))
  const calls: { id: string; thread: string; turn: string; resumed?: string; versions: number[] }[] = []
  const h = deliveryHost({ async run(role, body, _schema, _signal, _config, session) {
    const packet = JSON.parse(body), id: string = packet.work_item.id
    const thread = session!.resumed_thread ?? crypto.randomUUID(), turn = crypto.randomUUID()
    const files: DeliveryArtifact[] = packet.delivery_candidates
    const packages = files.filter(f => f.path && paths.includes(f.path))
    calls.push({ id, thread, turn, resumed: session!.resumed_thread, versions: packages.map(f => f.revision) })
    session!.event('session.started', { thread_id: thread })
    session!.event('session.turn', { thread_id: thread, turn_id: turn })
    const read = (path: string) => readFileSync(join(session!.directory, path))
    for (const file of packages) expect(createHash('sha256').update(read(file.path!)).digest('hex')).toBe(file.sha256)
    const output = (delivery?: unknown) => ({ thread_id: thread, turn_id: turn, output: { state: 'ready', summary: id + turn, delivery } })
    if (id === build || id === edit) {
      for (const path of paths) writeFileSync(join(session!.directory, path), id + path)
      return output({ files: paths.map(path => ({ path, name: path })) })
    }
    if (role !== 'verifier') return output()
    return output({ files: [], checks: files.map(f => ({ artifact_id: f.id, sha256: f.sha256,
      status: f.path === paths[0] && f.revision === 1 ? 'failed' : 'passed',
      method: '读取本轮交接并核对登记摘要', evidence: f.path ? read(f.path).toString() : f.name,
      ...(session!.resumed_thread && { resolution: '修订后已重新读取文件和清单' }) })) })
  } })
  try {
    h.settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'controlled', api_key_env: '' }, deliveryIdentity())
    const { id: maker, version: _, ...profile } = h.settings.agents().find(a => a.role === 'executor')!
    const editor = h.settings.saveAgent(undefined, { ...profile, name: 'P6 编辑' }, deliveryIdentity())
    const analyst = h.settings.saveAgent(undefined, { ...profile, name: 'P6 分析', runtime: 'antigravity_cli' }, deliveryIdentity())
    const step = (id: string, depends_on: string[] = []): PlanStep => ({ id, title: id, role: 'executor',
      agent_id: maker, depends_on, acceptance: '检查本阶段', input_files: [], output_files: [], write_paths: [] })
    const writer = { ...step(build), output_files: paths, write_paths: paths }
    const review = (source: string) => affected.map((id, index): PlanStep => {
      const verify = id === web || id === audit
      return { ...step(id, [build, ...source === edit ? [edit] : [], ...affected.slice(0, index)]),
        role: verify ? 'verifier' : 'executor', agent_id: verify ? undefined : analyst.id,
        acceptance: '检查 ' + source, input_files: verify ? inputs(source) : inputs(source).slice(1) }
    })
    const start = h.prepare([...kept.map(id => step(id)), writer, ...review(build)], undefined, ['native'], 3)
    const id = start.task.id, read = () => h.engine.taskGroup(id, 'local-owner')
    h.effects.start()
    await h.effects.idle()
    const before = read()
    expect(before.work_items.filter(w => w.outcome === 'completed'), before.task.blocker).toHaveLength(13)
    const draft = h.engine.saveTaskPlan(id, { expected_version: before.task.version,
      revision_request: { base_hash: before.plan!.hash, links: [], reason: '补充开发后原会话复验',
        actions: affected.map(step_id => ({ step_id, session: 'prefer_resume' as const,
          action: step_id === web || step_id === audit ? 'reverify' as const : 'modify' as const })) },
      steps: [{ ...writer, id: edit, title: edit, agent_id: editor.id, depends_on: [build], input_files: inputs(build) }, ...review(edit)] }, deliveryIdentity())
    expect(draft.pending_plan!.changes!.actions!.every(a => a.reason?.includes('待上游登记'))).toBe(true)
    // Model a legacy preflight hold using a temporary missing journal entry. No database row is edited.
    const entries = h.store.memory.entries, original = entries.find!
    const hidden = vi.spyOn(entries, 'find').mockImplementation((task, key) => {
      const entry = original(task, key)
      return entry?.kind === 'file.handoff' && entry.ticket_id === before.work_items.find(w => w.step_id === web)!.id ? undefined : entry
    })
    h.engine.approveTaskStage(id, { decision: 'approve', stage: 'plan', expected_version: draft.task.version,
      target_hash: draft.pending_plan!.hash, execution_hash: draft.pending_envelope!.hash }, deliveryIdentity())
    await h.effects.idle()
    hidden.mockRestore()
    const held = read()
    expect(held.task.blocker).toContain('交接记录')
    const completed = held.work_items.filter(w => w.outcome === 'completed').map(w => h.store.tickets.get(w.id)!)
    expect(completed).toHaveLength(10)
    expect(calls).toHaveLength(14)
    h.engine.resumeTaskExecution(id, { expected_version: held.task.version }, deliveryIdentity())
    await h.effects.idle()
    const end = read()
    expect(end.work_items.filter(w => w.outcome === 'completed'), end.task.blocker).toHaveLength(14)
    for (const ticket of completed) expect(h.store.tickets.get(ticket.id)).toEqual(ticket)
    expect(calls).toHaveLength(18)
    for (const name of affected) {
      const [first, next] = calls.filter(c => c.id === name)
      expect(next?.thread).toBe(first!.thread)
      expect(next?.resumed).toBe(first!.thread)
      expect(next?.turn).not.toBe(first!.turn)
      expect(next?.versions).toEqual(name === web || name === audit ? [2, 2] : [2])
      const current = h.store.tickets.get(end.work_items.find(w => w.step_id === name)!.id)!.assignments.at(-1)!
      expect(current.native).toMatchObject({ thread_id: first!.thread, turn_id: next!.turn, resumption: 'confirmed',
        runtime: name === web || name === audit ? 'codex_app_server' : 'antigravity_cli' })
    }
    expect(end.delivery!.checks.filter(c => c.status === 'failed')).toEqual(before.delivery!.checks.filter(c => c.status === 'failed'))
    expect(end.delivery!.stages!.filter(s => [web, audit].includes(s.step_id)).map(s => s.conclusion)).toEqual(['passed', 'passed'])
  } finally { await h.close() }
}, 30000)
