// A synthetic ACP peer. Only this process's private log reveals the model configuration EOF.
import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { basename, dirname, join } from 'node:path'

const [root, scenario, ...args] = process.argv.slice(2)
const audit = value => appendFileSync(join(root, 'trace'), JSON.stringify(value) + '\n')
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const argument = name => args.includes(name) ? args[args.indexOf(name) + 1] : undefined
const profile = argument('--add-dir')
const leases = readdirSync(join(dirname(profile), '.leases', basename(profile).slice(3)))
const settings = JSON.parse(argument('--settings') || '{}')
audit({ method: 'spawn', at: Date.now(), leases, agent: argument('--agent'), strict: settings.toolPermission,
  sandbox: args.includes('--sandbox'), pinned: settings.trustedWorkspaces?.includes(profile) })
const directory = join(root, '.gemini', 'antigravity-cli', 'log')
const now = new Date()
const stamp = new Date(+now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace('T', '_').replace(/[-:]/g, '')
const thread = 'original'
const profileCheck = scenario.startsWith('profile-')
const log = join(directory, 'acp-server-' + stamp + '-' + process.pid + '.log')
const first = !existsSync(join(root, 'started'))
writeFileSync(join(root, 'started'), '')
let restored = false
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  audit({ method, session: params.sessionId, mode: params.modeId, model: params.modelId })
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1,
    ...(profileCheck ? { agentInfo: { name: 'Antigravity ACP Server', version: '1.6.4' } } : {}),
    agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } } } })
  if (method === 'session/new' || method === 'session/load') {
    restored = method === 'session/load'
    if ((profileCheck || scenario === 'masked-eof') && scenario !== 'profile-missing') {
      mkdirSync(directory, { recursive: true })
      const dropped = scenario === 'profile-fallback'
      const prefix = 'I1227 15:21:37.207938      613 '
      const record = () => writeFileSync(log, [
        prefix + 'server.go:239] ACP Request received: ' + method,
        prefix + 'launcher.go:291] Failed to resolve GeminiDir ".gemini": falling back to default',
        ...(dropped ? [prefix + 'session_handlers.go:158] Agent "' + argument('--agent') + '" not found, falling back to default'] : []),
        restored ? prefix + 'session_handlers.go:826] Loading/Resuming session: ' + thread + ', cwd: synthetic'
          : prefix + 'server.go:1511] Creating new cascade trajectory (agentScript=' + !dropped + ')',
      ].join('\n'))
      if (scenario === 'profile-delayed') setTimeout(record, 70)
      else record()
    }
    return send({ id, result: { sessionId: thread, modes: { availableModes: [{ id: 'plan' }, { id: 'default' }, { id: 'auto' }] } } })
  }
  if (method === 'session/set_model' && !profileCheck && scenario !== 'submitted' && (first || scenario === 'persistent' || scenario === 'then-invalid')) {
    if (scenario === 'stderr-only') process.stderr.write('loadCodeAssist: EOF\n')
    if (!['missing-log', 'stderr-only'].includes(scenario) && (!restored || scenario !== 'then-invalid')) process.stdin.once('end', () => {
      mkdirSync(directory, { recursive: true })
      if (scenario === 'cancel-flush') { audit({ method: 'flush' }); setTimeout(() => {}, 500) }
      const eof = 'failed to get load code assist response: Post "https://private.invalid/v1internal:loadCodeAssist": EOF'
      const handler = scenario === 'background' ? 402 : 404
      appendFileSync(log, [
        '',
        'I1227 19:34:02.676177     295 server.go:239] ACP Request received: session/set_mode',
        'E1227 19:34:02.676676     295 server.go:896] failed to get model config: ' + eof,
        'I1227 19:34:02.680176     404 server.go:239] ACP Request received: session/set_model',
        'E1227 19:34:02.680176     ' + handler + ' server.go:896] failed to get model config: ' +
          (scenario === 'reject-model' ? 'model not found' : eof),
        ...(scenario === 'log-auth' ? ['E1227 19:34:02.680190     404 server.go:896] failed to get model config: 401 Unauthorized'] : []),
        ...(scenario === 'log-prompt' ? ['I1227 19:34:02.680199     405 server.go:239] ACP Request received: session/prompt'] : []),
      ].join('\n'))
    })
    const reason = {
      'masked-eof': 'invalid model', 'reject-model': 'invalid model', 'then-invalid': restored ? 'unknown model' : 'Invalid params',
      'auth': '401 Unauthorized', 'permission': '403 Permission denied', 'quota': 'quota exceeded', 'rate-limit': '429 Too Many Requests',
      'log-prompt': 'loadCodeAssist: EOF',
    }[scenario] ?? 'Invalid params'
    const data = {
      'missing-model': { code: 'MODEL_NOT_FOUND' }, 'auth-detail': { status: 'UNAUTHENTICATED' },
      'denied-detail': { code: 403 }, 'quota-detail': { reason: 'QUOTA_EXCEEDED' },
    }[scenario]
    return send({ id, error: { code: -32602, message: reason + ' private-error-sentinel', data } })
  }
  if (method === 'session/prompt') {
    if (scenario === 'submitted') return send({ id, error: { code: -32602, message: 'loadCodeAssist: EOF' } })
    send({ method: 'session/update', params: { sessionId: thread, update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '{"ok":true}' } } } })
    return send({ id, result: { sessionId: thread, stopReason: 'end_turn' } })
  }
  send({ id, result: {} })
})
