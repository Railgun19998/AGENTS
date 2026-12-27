// A synthetic ACP peer. Only this process's private log reveals the model configuration EOF.
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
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
let restored = false
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line)
  audit({ method, session: params.sessionId, mode: params.modeId })
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1,
    ...(profileCheck ? { agentInfo: { name: 'Antigravity ACP Server', version: '1.6.4' } } : {}),
    agentCapabilities: { loadSession: true, _meta: { antigravity: { systemPrompt: { append: true } } } } } })
  if (method === 'session/new' || method === 'session/load') {
    restored = method === 'session/load'
    if (profileCheck && scenario !== 'profile-missing') {
      mkdirSync(directory, { recursive: true })
      const dropped = scenario === 'profile-fallback'
      const prefix = 'I1227 15:21:37.207938      613 '
      const record = () => writeFileSync(join(directory, 'acp-server-' + stamp + '-' + process.pid + '.log'), [
        prefix + 'server.go:239] ACP Request received: ' + method,
        prefix + 'launcher.go:291] Failed to resolve GeminiDir ".gemini": falling back to default',
        ...(dropped ? [prefix + 'session_handlers.go:158] Agent "' + argument('--agent') + '" not found, falling back to default'] : []),
        prefix + 'server.go:1511] Creating new cascade trajectory (agentScript=' + !dropped + ')',
      ].join('\n'))
      if (scenario === 'profile-delayed') setTimeout(record, 70)
      else record()
    }
    return send({ id, result: { sessionId: thread, modes: { availableModes: [{ id: 'plan' }, { id: 'auto' }] } } })
  }
  if (method === 'session/set_model' && !profileCheck && scenario !== 'submitted' && (!restored || scenario === 'persistent' || scenario === 'then-invalid')) {
    if (!restored || scenario !== 'then-invalid') process.stdin.once('end', () => {
      mkdirSync(directory, { recursive: true })
      writeFileSync(join(directory, 'acp-server-' + stamp + '-' + process.pid + '.log'), [
        'I1223 22:44:07.432890     613 server.go:239] ACP Request received: session/set_model',
        'E1223 22:44:07.432890     613 server.go:886] failed to get model config: Post "https://private.invalid/v1internal:loadCodeAssist": EOF',
      ].join('\n'))
    })
    return send({ id, error: { code: -32602, message: scenario === 'reject-model' ? 'invalid model' : 'Invalid params' } })
  }
  if (method === 'session/prompt') {
    if (scenario === 'submitted') return send({ id, error: { code: -32602, message: 'loadCodeAssist: EOF' } })
    send({ method: 'session/update', params: { sessionId: thread, update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '{"ok":true}' } } } })
    return send({ id, result: { sessionId: thread, stopReason: 'end_turn' } })
  }
  send({ id, result: {} })
})
