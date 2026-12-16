/** M0 metadata only: never sends session/prompt or approves any operation. Raw evidence stays isolated. */
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { NATIVE_SAFETY_INSTRUCTIONS } from '../src/executor/adapters/native-session.ts'
import { runtimeEnvironment } from '../src/cluster/network.ts'
const directory = resolve(process.argv[2] ?? '.cache/candidates/agy-sandbox-codex-worker-2026-12-11/probes')
if (existsSync(join(directory, 'matrix.json'))) throw new Error('Probe evidence already exists')
mkdirSync(directory, { recursive: true })
const option = name => process.argv.slice(3).find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3)
const binary = option('binary') ?? process.env.LOCALAPPDATA + '\\agy\\bin\\agy.exe'
const proxy = option('proxy-file') ? JSON.parse(readFileSync(resolve(option('proxy-file')), 'utf8')) : undefined
const env = proxy ? runtimeEnvironment(proxy) : process.env
const version = spawnSync(binary, ['--version'], { encoding: 'utf8', windowsHide: true, env })
const rules = join(directory, 'rules'), cwd = join(directory, 'workspace')
mkdirSync(join(rules, '.agents/agents'), { recursive: true }); mkdirSync(cwd, { recursive: true })
const rule = `---\nname: cluster-native\ndescription: Host-scoped native session\nmainAgent: true\nsubagent: false\n---\n${NATIVE_SAFETY_INSTRUCTIONS}\n`
writeFileSync(join(rules, '.agents/agents/cluster-native.md'), rule)
const matrix = [
  { id: 'sandbox-default', sandbox: true, mode: 'default', agent: 'none' },
  { id: 'plain-default', sandbox: false, mode: 'default', agent: 'none' },
  { id: 'sandbox-auto', sandbox: true, mode: 'auto', agent: 'none' },
  { id: 'plain-auto', sandbox: false, mode: 'auto', agent: 'none' },
  { id: 'sandbox-custom', sandbox: true, mode: 'auto', agent: 'select' },
  { id: 'plain-custom', sandbox: false, mode: 'default', agent: 'select' },
  { id: 'sandbox-mount-only', sandbox: true, mode: 'auto', agent: 'mount' },
  { id: 'full-original', sandbox: false, full: true, mode: 'auto', agent: 'select' },
  { id: 'sandbox-plan', sandbox: true, mode: 'plan', agent: 'select', read_only: true },
]
async function probe(item, resumed) {
  const id = item.id + (resumed ? '-load' : '-new'), transcript = [], stdout = [], stderr = []
  const args = ['acp', '--disable-telemetry', '--log-file', join(directory, id + '.cli.log'),
    ...(item.agent !== 'none' ? ['--add-dir', rules] : []), ...(item.agent === 'select' ? ['--agent', 'cluster-native'] : []),
    ...(item.full ? ['--dangerously-skip-permissions'] : item.sandbox ? ['--sandbox'] : [])]
  const child = spawn(binary, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let sequence = 0, result = { id, args, resumed: !!resumed, clientCapabilities: {}, tools: null, tool_source: 'ACP initialize/session metadata has no authoritative tool inventory; no model self-report used' }
  const pending = new Map(), lines = createInterface({ input: child.stdout })
  const close = new Promise(resolve => { child.on('close', (code, signal) => resolve({ code, signal })); child.on('error', error => resolve({ error: error.code })) })
  child.stderr.on('data', data => stderr.push(data.toString()))
  child.stdout.on('data', data => stdout.push(data.toString()))
  lines.on('line', line => {
    transcript.push({ direction: 'receive', raw: line })
    try {
      const message = JSON.parse(line)
      if (message.method && message.id !== undefined) { send({ id: message.id, error: { code: -32601, message: 'Metadata-only probe rejects client requests' } }); return }
      if (pending.has(message.id)) { const next = pending.get(message.id); pending.delete(message.id); message.error ? next.reject(message.error) : next.resolve(message.result) }
    } catch {}
  })
  function send(value) { const line = JSON.stringify({ jsonrpc: '2.0', ...value }); transcript.push({ direction: 'send', raw: line }); child.stdin.write(line + '\n') }
  child.stdin.on('error', () => {})
  function rpc(method, params) {
    return Promise.race([new Promise((resolve, reject) => { const id = ++sequence; pending.set(id, { resolve, reject }); send({ id, method, params }) }),
      new Promise((_, reject) => { const timer = setTimeout(() => reject({ timeout: method }), 8000); timer.unref() }), close.then(value => Promise.reject({ closed: value }))])
  }
  try {
    result.initialize = await rpc('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agents-m0-metadata', version: '1' } })
    result.setup = await rpc(resumed ? 'session/load' : 'session/new', { cwd, mcpServers: [], ...(resumed ? { sessionId: resumed } : {}) })
    result.session_id = resumed ?? result.setup?.sessionId
    result.availableModes = result.setup?.modes?.availableModes
    result.mode_result = await rpc('session/set_mode', { sessionId: result.session_id, modeId: item.mode })
  } catch (error) { result.error = error }
  finally {
    lines.close(); child.stdin.end()
    const timer = setTimeout(() => child.kill(), 1000); timer.unref()
    result.exit = await close; clearTimeout(timer)
    writeFileSync(join(directory, id + '.protocol.json'), JSON.stringify(transcript, null, 2))
    writeFileSync(join(directory, id + '.stdout.log'), stdout.join(''))
    writeFileSync(join(directory, id + '.stderr.log'), stderr.join(''))
    writeFileSync(join(directory, id + '.json'), JSON.stringify(result, null, 2))
  }
  return result
}
const results = []
for (const item of matrix) {
  const first = await probe(item); results.push(first)
  // Loading a fabricated ID cannot establish whether a newly created session resumes.
  if (first.initialize?.agentCapabilities?.loadSession && first.session_id) results.push(await probe(item, first.session_id))
  else first.load_skipped = 'No real session/new ID or loadSession capability; no invented session ID used'
  writeFileSync(join(directory, 'matrix-progress.json'), JSON.stringify(results, null, 2))
  if (first.error?.code === -32000 && first.error?.message === 'Authentication required') break
}
writeFileSync(join(directory, 'matrix.json'), JSON.stringify({ binary, version: version.stdout?.trim(), version_exit: version.status, environment: { platform: process.platform, node: process.version, proxy_source: proxy ? 'explicit proxy-file, invocation only' : 'inherited', proxy_variables_present: ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY'].filter(key => !!env[key]) }, rule,
  model_calls: 0, prompts_sent: 0, implemented_client_capabilities: [], capabilities_comparison: 'Only empty capabilities is truthful; no fs/terminal handlers are implemented', results }, null, 2))
console.log(JSON.stringify({ metadata_cases: results.length, model_calls: 0, evidence: directory }))
