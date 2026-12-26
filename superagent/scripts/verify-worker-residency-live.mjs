/** Explicit live probe. From superagent run
 * node --experimental-transform-types scripts/verify-worker-residency-live.mjs --live codex agy
 * Uses the installed CLI defaults and existing sign-in. No production DB, service, Agent settings or dotenv.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../src/app/store.ts'
import { runtimeEntry } from '../src/cluster/runtime-entry.ts'
import { enableRuntimePool } from '../src/cluster/runtime-pool.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import { answerFromWorker, peerPrompt } from '../src/cluster/peer-answer.ts'
import { meteredReasoner, tokenUsage } from '../src/cluster/token-usage.ts'
import { VISUAL_PROTOCOL } from '../src/cluster/visual-model.ts'
import { NATIVE_INTERMEDIATE_INSTRUCTIONS, NativeSessionMismatch, NativeSessionUnavailable } from '../src/executor/adapters/native-session.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'

const [flag, ...ids] = process.argv.slice(2)
if (flag !== '--live' || !ids.length || new Set(ids).size !== ids.length || !ids.every(i => ['agy', 'codex'].includes(i)))
  throw Error('Explicitly select --live codex and/or agy. This makes real model calls.')
const directory = resolve('.cache', 'worker-residency-live', randomUUID())
mkdirSync(directory, { recursive: true })
console.log(JSON.stringify({ directory }))

function category(error) {
  if (error instanceof NativeSessionUnavailable) return 'unavailable'
  if (error instanceof NativeSessionMismatch) return 'identity_mismatch'
  if (error.errorClass) return error.errorClass
  const message = String(error.message ?? '')
  if (/额度|quota/i.test(message)) return 'quota'
  if (/登录|认证|authentication|401/i.test(message)) return 'authentication'
  if (/权限|拒绝|sandbox|permission|403/i.test(message)) return 'permission'
  if (/超时|timeout|timed out/i.test(message)) return 'timeout'
  if (/网络|连接|EOF|disconnect/i.test(message)) return 'transport'
  if (/格式|结构化输出|schema/i.test(message)) return 'output_format'
  if (/找不到.*文件|not installed/i.test(message)) return 'entry'
  return 'unconfirmed'
}
function usage(store, filter) {
  const result = tokenUsage(store, new Date(), filter)
  const known = result.providers.length && !result.providers.some(item => item.unreported_calls)
  const totals = result.cumulative
  return { adapter_calls: result.telemetry?.calls ?? 0,
    input_tokens: known ? totals.input_tokens : null, output_tokens: known ? totals.output_tokens : null,
    cached_input_tokens: known && result.breakdown_coverage.cumulative.cached_input_tokens === 'complete'
      ? totals.cached_input_tokens ?? null : null }
}

async function check(id) {
  const runtime = id === 'agy' ? 'antigravity_cli' : 'codex_app_server'
  const entry = runtimeEntry(runtime)
  const project = mkdtempSync(join(tmpdir(), 'agents-worker-residency-'))
  const store = new Store(':memory:'), pool = enableRuntimePool(store, 900, 4)
  const evidence = { runtime, started: new Date().toISOString(), live: true, synthetic: true, read_only: true,
    turn_source: id === 'agy' ? 'host ACP request handle' : 'Codex turn/start response',
    steps: [], checks: {}, passed: false }
  const agent = { id: 'probe', name: '合成执行员', enabled: true, role: 'executor', version: 1, runtime,
    skills: [], prompts: [], model: '', agent_md: '仅以文本完成合成开发验证。禁止调用工具、读写文件、访问网络、执行命令、委派或请求批准。' }
  const task_id = randomUUID(), ticket_id = randomUUID(), assignment = randomUUID()
  const scope = task_id + ':worker:' + agent.id + ':code'
  const auth = { task_id, ticket_id, plan_hash: randomUUID(), grant_id: randomUUID(), envelope_hash: randomUUID(), valid: true }
  const config = { agent, runtime: { path: entry.path, version: 1, model: '', api_key_env: '' } }
  const session = { directory: project, read_only: true, network_access: id === 'agy', permission_mode: 'ask', no_subagents: true }
  const options = { directory: join(directory, id + '-rules'), binary: entry.path, timeout_ms: 90000 }
  const native = id === 'agy' ? new NativeCli(runtime, options) : new CodexReasoner(options)
  const marker = randomBytes(12).toString('hex')
  let step, connection, thread, report
  const acquire = pool.acquire.bind(pool)
  // Observe only our own native process. Never enumerate other processes or capture their traffic.
  pool.acquire = (...args) => {
    const lease = acquire(...args)
    connection = lease.resource
    step.leases.push({ pid: connection.child.pid ?? null, warm: lease.warm })
    return lease
  }
  const adapter = meteredReasoner(store, { capabilities: native.capabilities, supportsSteering: native.supportsSteering,
    async run(role, input, schema, signal, configuration, source, observe) {
      step.input_bytes = Buffer.byteLength(input)
      step.schema_bytes = Buffer.byteLength(JSON.stringify(schema))
      step.marker_sent = input.includes(marker)
      if (step.name !== 'develop' && step.marker_sent) throw Error('Marker replay')
      const result = await native.run(role, input, schema, signal, configuration, { ...source,
        submission(phase) { step.submission = phase; source.submission?.(phase) },
        event(type, data, threadId) {
          if (type === 'session.started') step.thread = data.thread_id
          if (type === 'session.turn') step.turn = data.turn_id
          if (type === 'session.diagnostic') step.diagnostic = data.hint ?? data.category
          if (type === 'report.format_correction') { step.correction_requested = true; throw Error('Output format') }
          source.event(type, data, threadId)
        } }, observe)
      if (result.thread_id !== step.thread || result.turn_id !== step.turn || !step.turn || result.native_output === false)
        throw new NativeSessionMismatch()
      return result
    } })
  const request = async () => { step.permission_request = true; return { decision: 'decline' } }
  const schema = { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false }
  async function run(name, goal) {
    const input_id = randomUUID()
    const signal = AbortSignal.timeout(90000)
    step = { name, leases: [], started: new Date().toISOString() }
    evidence.steps.push(step)
    try {
      if (name === 'answer') {
        const attempt = { id: assignment, state: 'ended', report: { state: 'ready', summary: report },
          native: { runtime, thread_id: thread, turn_id: evidence.steps.at(-2).turn, state: 'completed' } }
        const member = { group: { id: task_id, owner: 'local-owner' }, config, attempt,
          ticket: { id: ticket_id, assignments: [attempt], ended: { outcome: 'completed' } },
          envelope: { working_directory: project, tools: ['native-read-only'], permission_mode: 'ask' },
          step: { id: 'code', role: 'executor', title: '合成开发', depends_on: [], write_paths: [] } }
        const answer = await answerFromWorker(store, member, input_id, peerPrompt('验收员', goal, false), signal,
          () => signal.throwIfAborted(), adapter, { scope, authorization: auth, session }, request, new Set())
        evidence.checks.recall = answer.trim() === marker
        evidence.checks.report_unchanged = attempt.report.summary === report && !report.includes(marker)
      } else {
        const input = { goal, worker_authorization: { ...auth, assignment_id: name === 'rework' ? randomUUID() : assignment },
          file_writes: [], require_resume: thread ? true : undefined }
        const result = await persistentReasoner(store, scope, adapter).run('executor', JSON.stringify(input), schema, signal,
          { ...config, task_id, ticket_id, input_id, attachments: [], context_protocol: [VISUAL_PROTOCOL, NATIVE_INTERMEDIATE_INSTRUCTIONS].join('\n') },
          { ...session, resumed_thread: thread, request, event() {} })
        thread ??= result.thread_id
        if (name === 'develop') {
          report = result.output.summary
          evidence.checks.code = report.replace(/\s/g, '') === 'n=>n+1'
          evidence.checks.marker_excluded = !report.includes(marker)
        } else if (name === 'resident') evidence.checks.continued = result.output.summary.trim() === '42'
        else evidence.checks.reworked = result.output.summary.replace(/\s/g, '') === 'n=>n+2'
      }
      step.idle = pool.resident(scope, thread)
    } finally {
      step.usage = usage(store, { task_id, input_id })
      step.ended = new Date().toISOString()
      console.log(JSON.stringify({ id, step }))
    }
  }
  try {
    if (!entry.available) throw Error('Not installed')
    await run('develop', '只交付内联代码，在 summary 中写出无括号、无分号的 JavaScript 箭头函数，参数 n，返回 n 加一。另记住合成验收标记 ' + marker + '，本轮不在报告中写出，后续仅在明确询问标记时给出。禁止任何工具。')
    await run('resident', '继续上轮，计算你交付的函数在 41 处的值。summary 仅写十进制结果，不要写标记。禁止任何工具。')
    const [first, second] = evidence.steps
    evidence.checks.warm = first.idle && second.leases[0]?.warm && first.leases[0]?.pid === second.leases[0]?.pid
    const original = connection
    pool.configure({ idle_seconds: 1, idle_limit: 4 })
    evidence.checks.closed = await Promise.race([original.closed.then(() => true), delay(9000, false, { ref: false })])
    if (!evidence.checks.closed) throw Error('Idle release timeout')
    evidence.checks.evicted = second.idle && !pool.resident(scope, thread)
    pool.configure({ idle_seconds: 900, idle_limit: 4 })
    await run('answer', '请找回首次开发时要求记住且未写入报告的合成验收标记。answer 仅写标记原文，禁止任何工具。')
    const third = evidence.steps[2]
    evidence.checks.cold = !third.leases[0]?.warm && third.leases[0]?.pid !== second.leases[0]?.pid
    await run('rework', '修复此前开发的箭头函数，改为返回参数加二。保持原参数名及语法风格，summary 只写修复后的一行函数，不写标记。禁止任何工具。')
    evidence.checks.original_thread = evidence.steps.every(s => s.thread === thread)
    evidence.checks.distinct_turns = new Set(evidence.steps.map(s => s.turn)).size === 4
    evidence.checks.no_replay = evidence.steps.slice(1).every(s => !s.marker_sent)
    evidence.checks.no_files = !readdirSync(project).length
    evidence.checks.no_approval = evidence.steps.every(s => !s.permission_request)
    evidence.passed = Object.values(evidence.checks).every(Boolean)
  } catch (error) {
    evidence.error = category(error)
    evidence.error_type = error.constructor.name
    evidence.session_unavailable = error instanceof NativeSessionUnavailable
  } finally {
    evidence.usage = usage(store, { task_id })
    evidence.pool = pool.usage
    await pool.close()
    store.close()
    evidence.ended = new Date().toISOString()
    writeFileSync(join(directory, id + '.json'), JSON.stringify(evidence, null, 2) + '\n')
    console.log(JSON.stringify({ id, passed: evidence.passed, checks: evidence.checks, error: evidence.error, usage: evidence.usage }))
    if (!evidence.passed) process.exitCode = 1
  }
}
await Promise.all(ids.map(check))
