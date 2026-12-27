/** Opt-in real CLI check. Read the selected models only, never open production work or a saved session. */
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
import { runtimeEntry } from '../src/cluster/runtime-entry.ts'
import { RuntimeSecrets } from '../src/cluster/runtime-secrets.ts'

const forceLate = process.argv.includes('--agy-short-deadline')
const ids = process.argv.slice(2).filter(id => id !== '--agy-short-deadline')
if (!ids.length || ids.some(id => !['antigravity_cli', 'claude_cli', 'codex_app_server', 'dsh'].includes(id)))
  throw new Error('Choose the CLI runtimes to verify.')
const db = new DatabaseSync(resolve('.local-cluster/data/orchestrator.sqlite'), { readOnly: true })
const config = JSON.parse(db.prepare("SELECT value FROM kv WHERE key='cluster-configuration'").get().value)
db.close()
const base = resolve('.cache/steering-lifecycle-live')
mkdirSync(base, { recursive: true })
const root = mkdtempSync(join(base, 'run-'))
const schema = { type: 'object', properties: { original: { type: 'string' }, extra: { type: 'string' } },
  required: ['original', 'extra'], additionalProperties: false }
const classify = error => {
  const message = String(error?.message)
  return [/quota|额度/i, /认证|登录|auth/i, /代理|网络|连接|network/i, /超时|timeout/i, /权限|禁止|拒绝/i,
    /模型|model/i, /输出|格式|JSON/i, /spawn|启动|ENOENT/i].map((rule, i) => rule.test(message)
    ? ['quota', 'authentication', 'network', 'timeout', 'permission', 'model', 'output', 'startup'][i] : null).find(Boolean) ?? 'runtime'
}
async function check(id) {
  const dir = join(root, id)
  mkdirSync(dir)
  const selected = config.agents.find(a => a.enabled && a.runtime === id && a.id === 'orchestrator')
    ?? config.agents.find(a => a.enabled && a.runtime === id && a.model)
  const runtime = config.runtimes[id] ?? { version: 0, path: '', model: '', api_key_env: '' }
  const provider = config.runtimes.provider_api
  const useProvider = id === 'dsh' && !runtime.model && !selected?.model && provider?.path
    && new URL(provider.path).origin === 'https://api.deepseek.com'
  const model = selected?.model || runtime.model || (useProvider ? provider.model : '')
  const settings = { runtime, proxy: config.harness?.proxy, prompt_purpose: 'chat', mode: 'agent',
    agent: { id: 'orchestrator', role: 'orchestrator', name: 'Synthetic check', enabled: true, runtime: id, model,
      reasoning_effort: selected?.reasoning_effort, version: 0, description: '', skills: [], prompts: [],
      agent_md: 'Synthetic text check only. No tools, files, commands, delegation, web or external communication.' } }
  const started = Date.now(), controller = new AbortController()
  const evidence = { id, started_at: new Date(started).toISOString(), model: model || 'CLI default',
    model_source: useProvider ? 'configured_deepseek' : selected?.model ? 'agent' : runtime.model ? 'runtime' : 'cli',
    synthetic: true, submissions: 0, passed: false, events: [] }
  const events = channel(id === 'claude_cli' ? 'agents.claude.lifecycle' : 'agents.agy.lifecycle'), listener = data => evidence.events.push(data)
  if (['claude_cli', 'antigravity_cli'].includes(id)) events.subscribe(listener)
  try {
    const entry = runtimeEntry(id, runtime.path)
    if (!entry.available) { evidence.error = 'entry_unavailable'; return }
    if (id !== 'dsh') {
      const version = execFileSync(entry.path, ['--version'], { cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 12000, stdio: ['ignore', 'pipe', 'ignore'] })
      evidence.version = version.match(/\d+\.\d+\.\d+(?:-[\w.-]+)?/)?.[0] ?? null
    } else {
      if (!model) { evidence.error = 'no_configured_model'; return }
      const env = runtime.api_key_env || 'DEEPSEEK_API_KEY'
      if (env !== 'DEEPSEEK_API_KEY') { evidence.error = 'nondefault_key'; return }
      if (!(new RuntimeSecrets(resolve('.env.local')).read(env) || process.env[env])) { evidence.error = 'not_configured'; return }
    }
    const options = { directory: dir, timeout_ms: 180000 }
    const short = id === 'antigravity_cli' && forceLate
    if (short) evidence.receipt_deadline_ms = 50
    const adapter = short ? new NativeCli(id, { ...options, steering_timeout_ms: 50 })
      : id === 'antigravity_cli' ? new AgyReasoner(options)
      : id === 'claude_cli' ? new NativeCli('claude_cli', options)
      : id === 'codex_app_server' ? new CodexReasoner(options)
      : new DshReasoner({ ...options, sessionsDirectory: join(dir, 'sessions'),
        apiKey: () => new RuntimeSecrets(resolve('.env.local')).read('DEEPSEEK_API_KEY') ?? process.env.DEEPSEEK_API_KEY })
    const original = randomUUID(), extra = randomUUID()
    let live, receipt
    // Use the workbench's existing read-only Claude profile, including its normal connection
    // settings. No interactive approvals and no operations outside the new, empty directory.
    const session = id === 'claude_cli' || short ? { directory: dir, read_only: true, network_access: false,
      permission_mode: 'ask', no_subagents: true, request: async () => ({ decision: 'decline' }),
      event(type, data) {
        if (type === 'native.result') evidence.events.push({ event: type, status: data.status, sequence: data.sequence, attribution: data.attribution })
      } } : undefined
    evidence.profile = session ? 'native_read_only' : 'text'
    const run = adapter.run('orchestrator',
      'Synthetic text test. No tools. Return only the required JSON with original equal to ' + original +
      ' and extra empty unless a follow-up supplies an extra value. Always retain original.',
      schema, AbortSignal.any([controller.signal, AbortSignal.timeout(185000)]), settings, session, turn => {
        if (!turn || live) return
        live = turn
        evidence.submitted_at = new Date().toISOString()
        evidence.submissions++
        receipt = turn.steer('Keep original unchanged. Set extra to ' + extra + '. No tools. Return the same JSON format.').then(async delivery => {
          evidence.initial = delivery.state
          const ack = delivery.confirmation ? await delivery.confirmation : delivery
          evidence.ack_at = new Date().toISOString()
          evidence.receipt = ack.state
          if (ack.state === 'unknown' && delivery.late_confirmation) {
            const late = await delivery.late_confirmation
            if (late) { evidence.late = late.state; evidence.late_at = new Date().toISOString() }
          }
        }).catch(() => { evidence.receipt = 'error' })
      })
    const result = await run
    await receipt
    evidence.same_thread = !!live && result.thread_id === live.thread_id
    evidence.original_retained = result.output.original === original
    evidence.guidance_applied = result.output.extra === extra
    evidence.passed = evidence.same_thread && evidence.original_retained && evidence.guidance_applied &&
      (evidence.late ?? evidence.receipt) === 'delivered' && (!short || evidence.receipt === 'unknown' && evidence.late === 'delivered')
  } catch (error) {
    evidence.error = evidence.events.find(row => row.failure)?.failure ?? classify(error)
    controller.abort()
  } finally {
    if (['claude_cli', 'antigravity_cli'].includes(id)) events.unsubscribe(listener)
    evidence.elapsed_ms = Date.now() - started
    writeFileSync(join(dir, 'evidence.json'), JSON.stringify(evidence, null, 2))
    const { events: _, ...summary } = evidence
    console.log(JSON.stringify(summary))
    if (!evidence.passed) process.exitCode = 1
  }
}
console.log(root)
await Promise.all([...new Set(ids)].map(check))
