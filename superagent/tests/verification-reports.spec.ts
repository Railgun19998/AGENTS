/** Real isolated workspaces and SQLite. Only the model responses are simulated. */
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { workspaceSha } from '../src/cluster/workspace-files.ts'
import { integrationHead } from '../src/cluster/workspace-integration.ts'
import { decideDelivery, deliveryHost, deliveryIdentity, gitFixtureApproval } from './fixtures/task-delivery.ts'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'

const hosts: ReturnType<typeof deliveryHost>[] = []
afterEach(async () => { for (const h of hosts.splice(0)) await h.close() })
const product = 'result.txt'
const legacyReport = 'artifacts/p7-device-live/reports/independent-verification.md'

async function verify(outcome: 'passed' | 'failed' | 'interrupted' | 'handoff' | 'supplement' | 'forged' | 'collision'
  | 'repair' | 'parallel' | 'redirect' | 'emulator' | 'omitted', longRepair = false) {
  const rounds: { scratch: string; summary: string; dependencies: unknown }[] = []
  const handoffs: { dependencies: unknown; history: unknown }[] = []
  const gated = outcome === 'supplement' || outcome === 'emulator' || outcome === 'omitted'
  const overlap = Promise.withResolvers<void>()
  const entered: string[] = []
  const pages: { text: string; next_offset: number | null }[] = []
  let original: { ref: string; sha256: string } | undefined
  let fake: string | undefined
  const h = deliveryHost({ async run(role, raw, _schema, _signal, _config, session) {
    const directory = session!.directory, input = JSON.parse(raw)
    const thread_id = session!.resumed_thread ?? crypto.randomUUID(), turn_id = crypto.randomUUID()
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    session!.submission?.('accepted')
    const reply = (summary: string, delivery: unknown) => ({ thread_id, turn_id, output: { state: 'ready', summary, delivery } })
    if (role === 'executor') {
      if (outcome === 'repair' && rounds.length) {
        const history = input.verification_history
        if (longRepair) {
          if (history[0].report) original = history[0].report.original
          else expect(history[0].report_continued).toBe(true)
          const { ref, sha256 } = original!
          // A resumed native thread gets only the new pages, indexed by the host's delta.
          pages.length = input.native_context_delta?.results?.['/worker_original_results']?.offset ?? 0
          for (const page of input.worker_original_results) pages.push(page.result)
          const offset = pages.length ? pages.at(-1)!.next_offset : 0
          if (offset !== null) return { thread_id, turn_id, output: { action: 'read_worker_original', ref, sha256, offset, length: 6000 } }
          expect(pages.length).toBeGreaterThan(1)
          history[0].report = JSON.parse(pages.map(p => p.text).join(''))
        }
        handoffs.push({ dependencies: input.dependencies, history })
      }
      writeFileSync(join(directory, product), outcome === 'repair' && rounds.length ? '43' : '42')
      if (outcome === 'forged') {
        const archive = join(directory, 'verification-reports', input.worker_authorization.task_id)
        mkdirSync(archive, { recursive: true })
        const path = join(archive, 'round-1.md')
        writeFileSync(path, '自称已经通过验收', { flag: 'wx' })
        fake = path
      }
      return reply('制作完成', { files: [{ name: product, path: product }], checks: [] })
    }
    if (role === 'document_builder') {
      expect(existsSync(join(directory, 'verification-reports'))).toBe(false)
      handoffs.push({ dependencies: input.dependencies, history: input.verification_history })
      return reply('已根据独立验收原文整理交付说明', { files: [], checks: [] })
    }
    expect(role).toBe('verifier')
    expect(directory).not.toBe(h.directory)
    expect(input.verification_report_dir).toBe('verification-reports')
    expect(input.work_item.write_paths).toEqual([])
    expect(input.verify_scratch_dir).toMatch(/^\.agents-verify\//)
    expect(input.file_writes).toEqual([input.verify_scratch_dir])
    expect(session!.resourcePaths).toEqual([input.verify_scratch_dir])
    const scratch = join(directory, input.verify_scratch_dir)
    if (outcome === 'parallel') {
      entered.push(input.work_item.id)
      if (entered.length === 2) overlap.resolve()
      const timer = setTimeout(() => overlap.reject(new Error('验收工单未并行执行')), 60_000)
      try { await overlap.promise } finally { clearTimeout(timer) }
    }
    const [candidate] = input.delivery_candidates
    const tool = { name: 'read_file', call_id: crypto.randomUUID(), thread_id, turn_id }
    session!.event('native.tool', { ...tool, status: 'started' })
    const actual = readFileSync(join(directory, product), 'utf8')
    session!.event('native.tool', { ...tool, status: 'completed' })
    writeFileSync(join(scratch, 'probe.txt'), actual, { flag: 'wx' })
    const expected = outcome === 'failed' || outcome === 'repair' ? '43' : '42'
    // A report must survive the 12,000-character preview limit of normal events.
    const body = outcome === 'failed' || longRepair && !rounds.length ? '实测记录。\n'.repeat(2100) : ''
    const summary = `${input.work_item.id} 第 ${rounds.length + 1} 次独立核对\n\n${body}预期 **${expected}**，实际 **${actual}**。`
    rounds.push({ scratch, summary, dependencies: input.dependencies })
    if (outcome === 'interrupted') throw new Error('模拟验收运行时中断，未提交报告')
    const scenarios = gated && outcome !== 'omitted' ? [{ item_id: 'sample', artifact_ids: [candidate.id],
      status: outcome === 'supplement' && rounds.length === 1 ? 'pending' : 'passed',
      environment: outcome === 'emulator' ? 'emulator' : 'real', cases: 1, input: product, expected, actual, method: '读取文件', reproduce: '对照测量记录',
      untested: rounds.length === 1 ? '等待补充核对' : '无' }] : undefined
    return reply(summary, { files: [], scenarios, checks: [{ artifact_id: candidate.id, sha256: candidate.sha256,
      method: '读取 result.txt 核对内容', evidence: actual, status: actual === expected ? 'passed' : 'failed',
      ...(outcome === 'repair' && rounds.length === 2 && { resolution: '已重新读取修订文件，测量值由 42 更正为 43' }) }] })
  } }, undefined, true)
  hosts.push(h)
  h.dispatcher.policy.workspacePolicy = 'host'
  // The host itself must select Worktrees for independent reviewers.
  if (outcome === 'parallel') initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner')
  const approved = h.prepare([
    { id: 'build', title: '制作', role: 'executor', acceptance: '输出测量值', depends_on: [],
      write_paths: [outcome === 'forged' ? '.' : product], output_files: [product] },
    { id: 'review', title: '复核', role: 'verifier', acceptance: '独立核对测量值', depends_on: ['build'],
      write_paths: outcome === 'handoff' ? [legacyReport] : [],
      ...(gated && { acceptance_items: [{ id: 'sample', outcome: '测量值符合预期',
        ...outcome === 'emulator' && { required_environment: 'device' as const } }] }) },
    ...outcome === 'handoff' || gated ? [{ id: 'notes', title: '整理', role: 'document_builder', acceptance: '依据上游验收结果编写说明',
      depends_on: ['review'], write_paths: [], ...(gated && { requires_acceptance: ['sample'] }) }] : [],
    ...outcome === 'parallel' ? [{ id: 'other', title: '复核二', role: 'verifier', acceptance: '第二个独立检查',
      depends_on: ['build'], write_paths: [] }] : [],
  ], undefined, ['native'], outcome === 'parallel' ? 2 : 1)
  const start = outcome === 'parallel' ? approved : gitFixtureApproval(h, approved)
  expect(start.grant?.scope).toMatchObject({ workspace_access: 'worktree', workspace_git_native: true })
  const { id, owner } = start.task
  const archive = join(h.directory, 'verification-reports', id)
  if (outcome === 'redirect') {
    const outside = join(dirname(h.directory), 'unrelated')
    mkdirSync(outside)
    mkdirSync(dirname(archive))
    symlinkSync(outside, archive, 'junction')
  }
  if (outcome === 'collision') {
    mkdirSync(archive, { recursive: true })
    writeFileSync(join(archive, 'round-1.md'), '用户已有的同名报告', { flag: 'wx' })
  }
  const detail = () => h.engine.taskGroup(id, owner)
  h.effects.start()
  await h.effects.idle()
  expect(rounds, detail().task.blocker).toHaveLength(outcome === 'forged' ? 0 : outcome === 'parallel' ? 2 : 1)
  for (const { scratch } of rounds) expect(existsSync(scratch)).toBe(false)
  return { h, id, detail, rounds, start, handoffs, fake, archive }
}

it('keeps the accepted candidate valid across a fresh verification and restart', async () => {
  const { h, id, detail, rounds, start, archive } = await verify('passed')
  expect(start.envelope).toMatchObject({ verification_reports: true })
  expect(start.grant?.scope).toMatchObject({ verification_reports: true })
  const original = join(h.directory, product)
  expect(readFileSync(original, 'utf8')).toBe('42')
  const head = integrationHead(h.store, id)!
  expect(head.state).toBe('published')
  expect(head.paths).toEqual([product])
  expect(readdirSync(archive)).toEqual(['round-1.md'])
  const first = readFileSync(join(archive, 'round-1.md'), 'utf8')
  expect(first).toBe(rounds[0]!.summary)
  await h.reopen()
  h.dispatcher.policy.workspacePolicy = 'host'
  h.effects.start()
  h.engine.dispatchVerification(id, { expected_version: detail().task.version, step_id: 'review',
    instruction: '再次核对原始测量值' }, deliveryIdentity())
  await h.effects.idle()
  expect(rounds, detail().task.blocker).toHaveLength(2)
  expect(rounds[1]!.dependencies).toMatchObject([{ step_id: 'review', report: { summary: first },
    verification_report: { round: 1, sha256: workspaceSha(first) } }])
  expect(rounds[1]!.scratch).not.toBe(rounds[0]!.scratch)
  expect(existsSync(rounds[1]!.scratch)).toBe(false)
  expect(integrationHead(h.store, id)!.digest).toBe(head.digest)
  const done = decideDelivery(h, id)
  expect(done.task.stage).toBe('completed')
  expect(done.delivery!.artifacts.map(f => f.path)).toEqual([product])
  await h.effects.idle()
  expect(readFileSync(original, 'utf8')).toBe('42')
  expect(readdirSync(archive).sort()).toEqual(['round-1.md', 'round-2.md'])
  expect(readFileSync(join(archive, 'round-1.md'), 'utf8')).toBe(first)
  expect(readFileSync(join(archive, 'round-2.md'), 'utf8')).toBe(rounds[1]!.summary)
  expect(done.delivery!.receipts?.map(r => r.archive?.round)).toEqual([1, 2])
}, 180_000)

it('retains completed negative findings without releasing a failed candidate', async () => {
  const { h, id, detail, rounds, archive } = await verify('failed')
  expect(detail().delivery?.checks.map(c => c.status)).toEqual(['failed'])
  expect(integrationHead(h.store, id)!.state).toBe('failed')
  expect(existsSync(join(h.directory, product))).toBe(false)
  const report = readFileSync(join(archive, 'round-1.md'), 'utf8')
  expect(report).toBe(rounds[0]!.summary)
  expect(detail().delivery?.receipts?.[0]?.archive).toMatchObject({ status: 'failed', round: 1,
    bytes: Buffer.byteLength(report), sha256: workspaceSha(report) })
  expect(() => decideDelivery(h, id)).toThrow()
}, 180_000)

it('does not issue a report on runtime failure', async () => {
  const { h, id, archive } = await verify('interrupted')
  expect(existsSync(join(h.directory, product))).toBe(false)
  expect(existsSync(archive) ? readdirSync(archive) : []).toEqual([])
  expect(() => decideDelivery(h, id)).toThrow()
}, 180_000)

it.each([false, true])('hands the exact prior failure to its producer for rework without trusting edited project copies (paged %s)', async paged => {
  const { h, id, detail, rounds, handoffs, archive } = await verify('repair', paged)
  expect(detail().delivery?.receipts?.[0]?.archive?.status).toBe('failed')
  writeFileSync(join(archive, 'round-1.md'), '外部修改，不能用作返工依据')
  h.engine.reworkSteps(id, ['build', 'review'].map(step_id => ({
    step_id, session: 'new' as const, instruction: '更正测量值并独立复验',
  })), deliveryIdentity())
  await h.effects.idle()
  expect(handoffs, detail().task.blocker).toHaveLength(1)
  expect(handoffs[0]!.history).toMatchObject([{ step_id: 'review', report: { summary: rounds[0]!.summary },
    verification_report: { round: 1, status: 'failed', sha256: workspaceSha(rounds[0]!.summary) } }])
  expect(rounds, detail().task.blocker).toHaveLength(2)
  expect(readFileSync(join(archive, 'round-1.md'), 'utf8')).toBe('外部修改，不能用作返工依据')
  expect(readFileSync(join(archive, 'round-2.md'), 'utf8')).toBe(rounds[1]!.summary)
  expect(detail().delivery?.receipts?.map(r => r.archive?.status)).toEqual(['failed', 'passed'])
  expect(readFileSync(join(h.directory, product), 'utf8')).toBe('43')
}, 180_000)

it('hands the documentation step the exact approved review and host file identity', async () => {
  const { h, id, detail, rounds, handoffs, archive, start } = await verify('handoff')
  expect(start.plan!.steps.find(s => s.id === 'review')!.write_paths).toEqual([])
  expect(existsSync(join(h.directory, legacyReport))).toBe(false)
  expect(handoffs, detail().task.blocker).toHaveLength(1)
  const report = readFileSync(join(archive, 'round-1.md'))
  const reviewer = start.envelope!.bindings!.find(b => b.step_id === 'review')!.configuration.agent
  expect(handoffs[0]!.dependencies).toMatchObject([{ step_id: 'review', agent_id: reviewer.id, report: { summary: rounds[0]!.summary },
    verification_report: { agent_name: reviewer.name, round: 1, path: `verification-reports/${id}/round-1.md`,
      status: 'passed', bytes: report.length, sha256: workspaceSha(report) } }])
}, 180_000)

it('keeps an earlier pending report and its linked supplement distinct for a gated downstream worker', async () => {
  const { h, id, detail, rounds, handoffs } = await verify('supplement')
  expect(handoffs).toHaveLength(0)
  h.engine.dispatchVerification(id, { expected_version: detail().task.version, step_id: 'review',
    instruction: '补验测量值' }, deliveryIdentity())
  await h.effects.idle()
  expect(handoffs, detail().task.blocker).toHaveLength(1)
  expect(handoffs[0]!.dependencies).toMatchObject([{ report: { summary: rounds[0]!.summary },
    verification_report: { round: 1, status: 'pending' } }])
  expect(handoffs[0]!.history).toMatchObject([{ report: { summary: rounds[1]!.summary },
    verification_report: { round: 2, status: 'passed' } }])
}, 180_000)

it('rejects a counterfeit report created by a whole-worktree producer before integration', async () => {
  const { h, id, fake, archive } = await verify('forged')
  expect(fake).toBeDefined()
  expect(existsSync(join(archive, 'round-1.md'))).toBe(false)
  expect(existsSync(join(h.directory, product))).toBe(false)
  expect(() => decideDelivery(h, id)).toThrow()
}, 180_000)

it('preserves a same-name report and rolls back the review without publishing', async () => {
  const { h, id, detail, archive } = await verify('collision')
  expect(readdirSync(archive)).toEqual(['round-1.md'])
  expect(readFileSync(join(archive, 'round-1.md'), 'utf8')).toBe('用户已有的同名报告')
  expect(detail().events.some(e => e.type === 'verification.report_archived')).toBe(false)
  expect(detail().delivery?.receipts ?? []).toEqual([])
  expect(integrationHead(h.store, id)?.state).not.toBe('published')
  expect(existsSync(join(h.directory, product))).toBe(false)
  expect(() => decideDelivery(h, id)).toThrow()
}, 180_000)

it('assigns distinct rounds to two concurrently running reviewers', async () => {
  const { detail, archive } = await verify('parallel')
  const receipts = detail().delivery!.receipts!
  expect(receipts.map(r => r.archive?.round)).toEqual([1, 2])
  expect(new Set(receipts.map(r => r.raw_report!.summary)).size).toBe(2)
  for (const r of receipts) {
    expect(readFileSync(join(archive, 'round-' + r.archive!.round + '.md'), 'utf8')).toBe(r.raw_report!.summary)
  }
}, 180_000)

it.each(['emulator', 'omitted'] as const)('does not mark an incomplete mandatory scenario passed (%s)', async mode => {
  const { detail, archive, handoffs, rounds } = await verify(mode)
  expect(handoffs).toHaveLength(0)
  expect(detail().delivery?.receipts?.[0]?.archive?.status).toBe('pending')
  expect(readFileSync(join(archive, 'round-1.md'), 'utf8')).toBe(rounds[0]!.summary)
}, 180_000)

it('does not follow a junction at the task archive leaf', async () => {
  const { h, detail } = await verify('redirect')
  expect(readdirSync(join(dirname(h.directory), 'unrelated'))).toEqual([])
  expect(detail().events.some(e => e.type === 'verification.report_archived')).toBe(false)
  expect(detail().delivery?.receipts ?? []).toEqual([])
  expect(existsSync(join(h.directory, product))).toBe(false)
}, 180_000)
