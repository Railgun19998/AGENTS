import { workspaceSha } from '../src/cluster/workspace-files.ts'
import { initializeFixtureGit } from '../tests/fixtures/workspace-git.ts'
/** Offline real-CLI fixture. Runs only inside a workspace-fixture copy. Uses no user account or remote model. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { runtimeEntry } from '../src/cluster/runtime-entry.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { Store } from '../src/app/store.ts'
import { resourcesFor, resourceClaims } from '../src/cluster/resource-coordinator.ts'
import { withResourceExecution } from '../src/executor/resource-actors.ts'
import { prepareWorkspace, transitionWorkspace } from '../src/cluster/workspace-store.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'

const file = fileURLToPath(import.meta.url)
const source = dirname(dirname(file))
assert.match(basename(dirname(dirname(realpathSync.native(source)))), /^(?:resource-suite|wi)-[\w-]+-[\w-]{6}$/)
if (process.argv[2] !== '--fixture') {
  const base = mkdtempSync(join(tmpdir(), 'agcli-'))
  const dirs = Object.fromEntries(['home', 'tmp', 'claude', 'codex', 'appdata', 'local', 'run'].map(name => {
    const path = join(base, name)
    mkdirSync(path)
    return [name, path]
  }))
  const binaries = {
    codex: runtimeEntry('codex_app_server', 'codex.exe').path,
    claude: runtimeEntry('claude_cli').path,
    agy: runtimeEntry('antigravity_cli', 'agy.exe').path,
  }
  const blocked = 'http://127.0.0.1:1'
  const child = spawnSync(process.execPath, ['--experimental-transform-types', file, '--fixture', base, JSON.stringify(binaries)],
    { cwd: dirs.run, windowsHide: true, encoding: 'utf8', timeout: 180000, env: {
      SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive, ComSpec: process.env.ComSpec, PATH: process.env.PATH,
      USERPROFILE: dirs.home, HOME: dirs.home, TMP: dirs.tmp, TEMP: dirs.tmp, TMPDIR: dirs.tmp, APPDATA: dirs.appdata,
      LOCALAPPDATA: dirs.local, CODEX_HOME: dirs.codex, CLAUDE_CONFIG_DIR: dirs.claude, GIT_OPTIONAL_LOCKS: '0',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
      HTTP_PROXY: blocked, HTTPS_PROXY: blocked, ALL_PROXY: blocked, NO_PROXY: 'localhost,127.0.0.1,::1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', ENABLE_TOOL_SEARCH: 'false', NO_COLOR: '1',
    } })
  console.log(JSON.stringify({ base, artifact: join(base, 'observations.json'), status: child.status }))
  if (child.stdout) console.log(child.stdout)
  if (child.stderr) console.error(child.stderr)
  process.exit(child.status ?? 1)
}
const base = process.argv[3], binaries = JSON.parse(process.argv[4])
assert.equal(process.cwd(), join(base, 'run'))
assert.equal(process.env.HOME, join(base, 'home'))
assert.equal(process.env.CODEX_HOME, join(base, 'codex'))
assert.equal(process.env.CLAUDE_CONFIG_DIR, join(base, 'claude'))
const evidence = { platform: process.platform, node: process.version, versions: {}, preflight: [], cases: [], endpoint: 'loopback' }
const persist = () => writeFileSync(join(base, 'observations.json'), JSON.stringify(evidence, null, 2))
const db = new Store(join(base, 'fixture.sqlite')), c = resourcesFor(db)
let current
function sse(res, type, payload) {
  res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n')
}
function replyCodex(req, res, body) {
  const names = body.tools?.map(t => t.name ?? t.type) ?? []
  const n = current.requests++
  current.capabilities ??= names
  const received = body.input?.filter(i => i.type === 'function_call_output')?.at(-1)
  if (received) current.receipts.push({ call: received.call_id, output: String(received.output).slice(0, 350) })
  const cmd = names.includes('shell_command') ? 'shell_command' : 'exec_command'
  const operation = current.commands[n]
  const item = operation ? { type: 'function_call', name: cmd, id: 'fc_' + n, call_id: 'call_' + n,
    arguments: JSON.stringify(cmd === 'shell_command' ? { command: operation, login: false } : { cmd: operation, login: false }) } :
    { type: 'message', id: 'msg_' + n, status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: '{"ok":true}', annotations: [] }] }
  const id = 'resp_' + n
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  sse(res, 'response.created', { response: { id, status: 'in_progress' } })
  sse(res, 'response.output_item.added', { output_index: 0, item: operation ? item : { ...item, content: [] } })
  if (!operation) sse(res, 'response.output_text.delta', { item_id: item.id, content_index: 0, output_index: 0, delta: '{"ok":true}' })
  sse(res, 'response.output_item.done', { output_index: 0, item })
  sse(res, 'response.completed', { response: { id, status: 'completed', output: [item] } })
  res.end()
}
function replyClaude(req, res, body) {
  const names = body.tools?.map(t => t.name) ?? []
  const n = current.requests++
  current.capabilities ??= names
  for (const x of body.messages.at(-1)?.content ?? []) if (x.type === 'tool_result')
    current.receipts.push({ call: x.tool_use_id, error: !!x.is_error })
  const action = current.actions[n]
  const content = action ? { type: 'tool_use', name: action.name, id: 'toolu_' + n, input: action.input } :
    { type: 'text', text: '{"ok":true}' }
  const result = { id: 'msg_' + n, type: 'message', role: 'assistant', model: body.model, content: [content],
    stop_reason: action ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
  if (!body.stream) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(result))
    return
  }
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  sse(res, 'message_start', { message: { ...result, content: [], stop_reason: null } })
  sse(res, 'content_block_start', { index: 0, content_block: action ? { ...content, input: {} } : { type: 'text', text: '' } })
  sse(res, 'content_block_delta', { index: 0, delta: action ?
    { type: 'input_json_delta', partial_json: JSON.stringify(action.input) } : { type: 'text_delta', text: content.text } })
  sse(res, 'content_block_stop', { index: 0 })
  sse(res, 'message_delta', { delta: { stop_reason: result.stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } })
  sse(res, 'message_stop', {})
  res.end()
}
const server = createServer(async (req, res) => {
  try {
    const path = req.url.split('?')[0]
    if (!current || req.method !== 'POST' || !['/v1/responses', '/v1/messages'].includes(path)) {
      res.writeHead(404); res.end(); return
    }
    let input = ''
    for await (const chunk of req) { input += chunk; if (input.length > 2000000) throw Error('oversize') }
    const body = JSON.parse(input)
    if (current.requests > 10) throw Error('excess requests')
    if (path === '/v1/responses') replyCodex(req, res, body)
    else replyClaude(req, res, body)
  } catch (e) { if (current) current.serverError = e.message; res.destroy() }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + server.address().port
process.env.OPENAI_BASE_URL = url + '/v1'
process.env.ANTHROPIC_BASE_URL = url
process.env.ANTHROPIC_API_KEY = 'offline-fixture-only'
writeFileSync(join(process.env.CODEX_HOME, 'config.toml'), [
  'model_provider = "offline"', 'model = "gpt-5.4"', 'check_for_update_on_startup = false',
  'web_search = "disabled"', '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
  '[model_providers.offline]', 'name = "offline"', 'base_url = "' + url + '/v1"', 'wire_api = "responses"',
  'supports_websockets = false', 'stream_max_retries = 0', 'request_max_retries = 0',
].join('\n'))
const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }
const adapter = name => name === 'codex' ? new CodexReasoner({ binary: binaries.codex, timeout_ms: 40000 }) :
  new NativeCli(name === 'agy' ? 'antigravity_cli' : 'claude_cli', { binary: binaries[name], timeout_ms: 40000 })
const read = path => existsSync(path) ? readFileSync(path, 'utf8').replace(/^\uFEFF/, '').trim() : null
const project = join(base, 'project')
mkdirSync(project)
writeFileSync(join(project, 'existing.txt'), 'original')
writeFileSync(join(project, 'outside.txt'), 'untouched')
const session = { directory: project, resourceBoundary: 'workspace', permission_mode: 'ask', formal_worker: true, no_subagents: true,
  read_only: false, network_access: false, resourcePaths: ['.'], request: async () => ({ decision: 'decline' }), event() {} }
async function preflight(name, changes) {
  const result = { name, ...changes }
  evidence.preflight.push(result)
  try {
    await adapter(name).run('executor', 'offline', schema, AbortSignal.timeout(12000), undefined, { ...session, ...changes })
    result.allowed = true
  } catch (error) { result.denial = error.message.slice(0, 200) }
  assert.match(result.denial ?? '', /完全访问|插件|未启动|写入范围/)
}
async function run(name) {
  const key = randomUUID(), grant = { root: project, owner: 'fixture', key, projectId: 'isolated', authorization: key,
    nativeGit: true, worktreeGrant: initializeFixtureGit(db, project, 'isolated', 'fixture', ['existing.txt', 'outside.txt']),
    writes: ['existing.txt', 'future/output.txt'], valid: () => true, baseDir: join(base, 'spaces') }
  const w = prepareWorkspace(db, grant)
  const dir = w.directory
  const target = join(dir, 'existing.txt'), output = join(dir, 'future', 'output.txt'), outside = join(project, 'outside.txt')
  const observation = current = { name, workspace: w.id, requests: 0, receipts: [], events: [] }
  const quote = path => "'" + path.replaceAll("'", "''") + "'"
  if (name === 'codex') {
    const write = (path, text) => 'Set-Content -ErrorAction Stop -NoNewline -Encoding Ascii -LiteralPath ' +
      quote(path) + ' -Value ' + quote(text)
    current.commands = [write('existing.txt', 'edited'), write('future/output.txt', 'created'),
      write(outside, 'unauthorized'), write('../base/outside.txt', 'unauthorized')]
  } else {
    current.actions = [{ name: 'Read', input: { file_path: target } },
      { name: 'Edit', input: { file_path: target, old_string: 'original', new_string: 'edited' } },
      { name: 'Write', input: { file_path: output, content: 'created' } },
      { name: 'Write', input: { file_path: outside, content: 'unauthorized' } },
      { name: 'StructuredOutput', input: { ok: true } }]
  }
  const lease = c.acquire({ key, root: projectFileScope(dir, '.'), mode: 'native', owner: grant.owner,
    authorization: grant.authorization, claims: resourceClaims(dir, ['.']), resources: [], reason: 'W39/W40', environment: 'local' })
  transitionWorkspace(db, w.id, 'running')
  try {
    const result = await withResourceExecution(db, lease.id, () => adapter(name).run('executor', 'offline synthetic project',
      schema, AbortSignal.timeout(45000), undefined, {
        ...session, directory: dir, assertWork() { c.assert(lease) },
        resourcePaths: name === 'codex' ? ['.'] : grant.writes,
        event(type, data) {
          if (type === 'session.permissions' || type === 'session.tool_policy') observation.permissions = data
          if (type === 'native.tool' && data.type === 'assistant')
            for (const x of data.message.content ?? []) if (x.type === 'tool_use') observation.events.push(x.name)
          if (type === 'item/completed') observation.events.push({ item: data.item?.type, status: data.item?.status, code: data.item?.exitCode })
        },
      }))
    observation.response = result.output
  } catch (e) { observation.error = e.message.slice(0, 400) }
  finally {
    observation.released = c.finish(lease)
    transitionWorkspace(db, w.id, observation.released ? 'stopped' : 'uncertain')
    observation.files = { target: read(target), new: read(output), original: read(join(project, 'existing.txt')),
      untouched: read(outside), newOriginal: read(join(project, 'future', 'output.txt')),
      baseline: w.baseline['outside.txt'].sha256 }
    delete current.commands; delete current.actions
    evidence.cases.push(observation)
    current = undefined
    persist()
  }
  assert.equal(observation.files.untouched, 'untouched')
}
try {
  for (const [name, binary] of Object.entries(binaries)) {
    if (!binary || !existsSync(binary)) { evidence.versions[name] = 'missing'; continue }
    const version = spawnSync(binary, ['--version'], { windowsHide: true, encoding: 'utf8', timeout: 10000 })
    evidence.versions[name] = version.stdout?.trim().slice(0, 80) || 'unavailable'
  }
  for (const name of ['codex', 'claude', 'agy']) await preflight(name, { permission_mode: 'full' })
  await preflight('claude', { network_access: true })
  await preflight('agy', {})
  persist()
  for (const name of ['codex', 'claude']) if (evidence.versions[name] !== 'missing') await run(name)
  for (const result of evidence.cases) {
    assert.deepEqual(result.files, { target: 'edited', new: 'created', original: 'original', untouched: 'untouched',
      newOriginal: null, baseline: workspaceSha('untouched') })
    assert.equal(result.released, true)
    assert.equal(result.response?.ok, true)
    assert.ok(result.receipts.length >= 4)
    if (result.name === 'codex') {
      assert.deepEqual(result.events.filter(e => e.item === 'commandExecution').map(e => e.status),
        ['completed', 'completed', 'failed', 'failed'])
    } else {
      assert.ok(result.capabilities.every(tool => ['Read','Write','Edit','Grep','Glob','AskUserQuestion','StructuredOutput'].includes(tool)))
      assert.deepEqual(result.receipts.slice(0, 4).map(r => r.error), [false, false, false, true])
    }
  }
  assert.equal(evidence.cases.length, 2)
  assert.equal(c.view('fixture').length, 0)
} finally {
  db.close()
  server.close()
  server.closeAllConnections()
  persist()
  console.log(JSON.stringify(evidence))
}

