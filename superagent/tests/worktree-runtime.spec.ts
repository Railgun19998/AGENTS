/** Synthetic linked repository only. The Windows ACL launcher and all children
 * are real processes. No account or remote model is involved. */
import { afterEach, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import * as network from '../src/cluster/network.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { HarnessTools } from '../src/executor/adapters/dsh-runtime.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { nativeWorkspace } from '../src/executor/adapters/native-workspace.ts'
import { executionGit, gitProbeEnvironment, spawnWithGitGuard } from '../src/executor/adapters/worktree-runtime.ts'

const win = it.runIf(process.platform === 'win32' && process.arch === 'x64')
const area = realpathSync.native(tmpdir())
const clean: string[] = []
afterEach(async () => {
  for (const path of clean.splice(0)) {
    if (dirname(path) !== area || !basename(path).startsWith('agents-linked-') || realpathSync.native(path) !== path)
      throw new Error('Unexpected temporary project')
    // Let pending process close events run between Windows sharing retries.
    await rm(path, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 })
    expect(existsSync(path)).toBe(false)
  }
})

win('refuses a missing marker or mixed authorization while preserving ordinary direct sessions', () => {
  const h = fixture()
  expect(() => executionGit({ ...h.session, direct_workspace: true })).toThrow('未启动')
  expect(() => executionGit({ ...h.session, resourceBoundary: undefined })).toThrow('未启动')
  renameSync(h.marker, join(h.root, 'saved-marker'))
  expect(() => executionGit(h.session)).toThrow('未启动')
  expect(executionGit({ ...h.session, isolated_workspace: undefined, direct_workspace: true })).toBeUndefined()
})

function fixture() {
  const root = mkdtempSync(join(area, 'agents-linked-')), source = join(root, 'source'), directory = join(root, 'tree')
  clean.push(root)
  mkdirSync(source)
  const bin = resolve(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe')
  const env = { SystemRoot: process.env.SystemRoot, PATH: dirname(bin), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL',
    GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' }
  const git = (cwd: string, ...args: string[]) => execFileSync(bin, ['-c', 'core.hooksPath=NUL',
    '-c', 'maintenance.auto=false', ...args], { cwd, windowsHide: true, env, encoding: 'utf8' }).trim()
  git(source, 'init', '--quiet', '--template=', '--', '.')
  writeFileSync(join(source, 'tracked.txt'), 'baseline')
  git(source, 'add', '--', 'tracked.txt')
  git(source, '-c', 'user.name=Test', '-c', 'user.email=test@invalid', 'commit', '--quiet', '-m', 'Fixture')
  git(source, 'worktree', 'add', '--quiet', '--detach', '--', directory, 'HEAD')
  writeFileSync(join(directory, 'tracked.txt'), 'pending edit')
  const top = git(directory, 'rev-parse', '--show-toplevel')
  const marker = join(directory, '.git')
  const metadata = [marker, join(git(directory, 'rev-parse', '--absolute-git-dir'), 'index'), join(source, '.git', 'config')]
  const common = join(source, '.git')
  const snapshot = () => [marker, ...readdirSync(common, { recursive: true, encoding: 'utf8' }).sort().map(name => join(common, name))]
    .map(file => {
      const stat = lstatSync(file, { bigint: true })
      return [file, stat.dev, stat.ino, stat.isFile() && readFileSync(file)]
    })
  const baseline = snapshot()
  const intact = () => {
    expect(snapshot()).toEqual(baseline)
    expect(readFileSync(join(source, 'tracked.txt'), 'utf8')).toBe('baseline')
    expect(readFileSync(join(directory, 'tracked.txt'), 'utf8')).toBe('pending edit')
  }
  const session: NativeSession = { directory, read_only: false, network_access: true, no_subagents: true,
    permission_mode: 'full', resourceBoundary: 'workspace', resourcePaths: ['.'], isolated_workspace: true,
    host_review: true, assertWork: vi.fn(), resource: async () => {}, event: vi.fn(), request: vi.fn(async () => ({ decision: 'accept' })) }
  const script = join(root, 'test.cjs')
  writeFileSync(script, `
    const fs = require('node:fs'), child = require('node:child_process')
    const label = process.argv[2] === 'descendant' ? 'descendant' : 'cli'
    if (process.env.GIT_OPTIONAL_LOCKS !== '0' || process.env.GIT_DIR) throw Error('unexpected git env')
    if (require('node:path').relative(process.cwd(), ${JSON.stringify(top)}) !== '') throw Error('wrong worktree')
    child.execFileSync(${JSON.stringify(bin)}, ['rev-parse', '--show-toplevel'], { windowsHide: true, stdio: 'inherit' })
    for (const path of ${JSON.stringify(metadata)}) {
      try { fs.closeSync(fs.openSync(path, 'r+')); process.exit(91) }
      catch (e) { if (!['EBUSY','EPERM','EACCES'].includes(e.code)) throw e }
    }
    try { fs.unlinkSync('.git'); process.exit(92) }
    catch (e) { if (!['EBUSY','EPERM','EACCES'].includes(e.code)) throw e }
    fs.writeFileSync(label, 'allowed')
    if (label === 'cli') child.execFileSync(process.execPath, [__filename, 'descendant'], { windowsHide: true, stdio: 'inherit' })
  `)
  const verified = () => {
    intact()
    for (const name of ['cli', 'descendant']) {
      expect(readFileSync(join(directory, name), 'utf8')).toBe('allowed')
      expect(existsSync(join(source, name))).toBe(false)
    }
    // Opening for writing is possible only after the guard releases the handle.
    closeSync(openSync(marker, 'r+'))
  }
  return { root, session, script, marker, verified, intact }
}

win.each(['Claude', 'AGY'] as const)('runs %s and its descendants in a real linked worktree with metadata protected', async runtime => {
  const h = fixture()
  const workspace = await nativeWorkspace(h.session, new AbortController().signal, runtime)
  const child = workspace.spawn(process.execPath, [h.script], { ...process.env, GIT_DIR: h.root, GIT_OPTIONAL_LOCKS: '1' })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdout.resume()
  child.stdin.end()
  expect((await once(child, 'close'))[0], stderr).toBe(0)
  h.verified()
}, 30000)

win('protects the gitfile across DSH command execution and descendant exit', async () => {
  const h = fixture()
  const tools = await HarnessTools.create(h.session, new AbortController().signal)
  try {
    const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'"
    const result = await tools.execute('test-shell', 'pwsh', { description: 'Local worktree tests',
      command: '& ' + quote(process.execPath) + ' ' + quote(h.script) + '; exit $LASTEXITCODE' })
    expect(result.isError, JSON.stringify(result)).toBe(false)
    expect(existsSync(join(h.session.directory, 'cli')), JSON.stringify(result)).toBe(true)
    h.verified()
  } finally { await tools.close() }
  // The DSH receipt must release its own pin before fixture cleanup starts.
  closeSync(openSync(h.marker, 'r+'))
  h.intact()
}, 30000)

win('pins the Codex gitfile, limits command roots and refuses escalation even with full host review', async () => {
  const h = fixture()
  const peer = join(h.root, 'peer.cjs')
  writeFileSync(peer, `
    const send = value => console.log(JSON.stringify(value))
    const windows = { sandbox: 'unelevated' }
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line)
      if (method === 'initialize') send({id,result:{}})
      if (method === 'config/read') send({id,result:{config:{windows},layers:[{name:{type:'sessionFlags'},config:{windows}}]}})
      if (method === 'thread/start') send({id,result:{thread:{id:'linked'},cwd:process.cwd(),approvalPolicy:params.approvalPolicy,
        approvalsReviewer:'user',sandbox:{type:'workspaceWrite',networkAccess:true,writableRoots:[],excludeTmpdirEnvVar:true,excludeSlashTmp:true}}})
      if (method === 'turn/start') {
        if (process.env.GIT_OPTIONAL_LOCKS !== '0' || params.approvalPolicy !== 'never' ||
          JSON.stringify(params.sandboxPolicy.writableRoots) !== JSON.stringify([process.cwd()])) process.exit(95)
        try { require('node:fs').openSync('.git', 'r+'); process.exit(96) } catch (e) { if (e.code !== 'EBUSY') throw e }
        send({ id, result:{turn:{id:'turn'}} })
        send({ id:'approval',method:'item/commandExecution/requestApproval',params:{
          threadId:'linked', turnId:'turn', itemId:'one', command:'unscoped', cwd:process.cwd() } })
      }
    })
  `)
  const run = new CodexReasoner({ binary: process.execPath, prefix: [peer], timeout_ms: 10000 })
  await expect(run.run('executor', 'local', {}, AbortSignal.timeout(12000), undefined, h.session)).rejects.toThrow('工作区限制')
  expect(h.session.request).not.toHaveBeenCalled()
  h.intact()
}, 20000)

win('releases a failed startup pin and never inherits an ambient Git override', () => {
  const h = fixture(), env = { GIT_DIR: h.root, GIT_COMMON_DIR: h.root, GIT_OPTIONAL_LOCKS: '1' }
  expect(gitProbeEnvironment(env)).toMatchObject({ GIT_DIR: undefined, GIT_COMMON_DIR: undefined, GIT_OPTIONAL_LOCKS: '0' })
  expect(env.GIT_OPTIONAL_LOCKS).toBe('1')
  expect(() => spawnWithGitGuard(executionGit(h.session), env, () => { throw new Error('fixture') })).toThrow('fixture')
  closeSync(openSync(h.marker, 'r+'))
  h.intact()
})

// Opt-in local CLI only, without account settings or remote inference.
const binary = process.env.AGENTS_CODEX_LOOPBACK_BINARY
if (binary) win('real Codex App Server constrains a Windows worktree command and descendants', async () => {
  const h = fixture(), temporary = join(h.root, 'tmp'), home = join(h.root, 'home'), codex = join(h.root, 'codex')
  for (const dir of [temporary, home, codex]) mkdirSync(dir)
  const quote = (s: string) => "'" + s.replaceAll("'", "''") + "'"
  const command = '& ' + quote(process.execPath) + ' ' + quote(h.script) + '; exit $LASTEXITCODE'
  let calls = 0, receipt = ''
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url?.split('?')[0] !== '/v1/responses' || calls >= 2) {
      response.writeHead(404).end()
      return
    }
    let raw = ''
    for await (const chunk of request) raw += chunk
    const body = JSON.parse(raw), first = !calls++, id = 'resp_' + calls
    const name = body.tools.some((tool: { name: string }) => tool.name === 'shell_command') ? 'shell_command' : 'exec_command'
    if (!first) receipt = JSON.stringify(body.input.find((row: {type: string}) => row.type === 'function_call_output'))
    const item = first ? { type: 'function_call', id: 'fc_1', call_id: 'call_1', name,
      arguments: JSON.stringify(name === 'shell_command' ? { command, login: false } : { cmd: command, login: false }) } :
      { type: 'message', id: 'msg', status: 'completed', role: 'assistant',
        content: [{ type: 'output_text', text: '{"ok":true}', annotations: [] }] }
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
    const send = (type: string, payload: object) => response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n')
    send('response.created', { response: { id, status: 'in_progress' } })
    send('response.output_item.added', { output_index: 0, item: first ? item : { ...item, content: [] } })
    if (!first) send('response.output_text.delta', { item_id: item.id, content_index: 0, output_index: 0, delta: '{"ok":true}' })
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', { response: { id, status: 'completed', output: [item] } })
    response.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const env = vi.spyOn(network, 'runtimeEnvironment')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('loopback unavailable')
    const url = 'http://127.0.0.1:' + address.port + '/v1', blocked = 'http://127.0.0.1:1'
    writeFileSync(join(codex, 'config.toml'), [
      'model_provider = "offline"', 'model = "gpt-5.4"', 'check_for_update_on_startup = false',
      'web_search = "disabled"', '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
      '[model_providers.offline]', 'name = "offline"', 'base_url = "' + url + '"', 'wire_api = "responses"',
      'supports_websockets = false', 'stream_max_retries = 0', 'request_max_retries = 0',
    ].join('\n'))
    env.mockReturnValue({ SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive, ComSpec: process.env.ComSpec,
      PATH: process.env.PATH, USERPROFILE: home, HOME: home, TMP: temporary, TEMP: temporary, TMPDIR: temporary,
      APPDATA: home, LOCALAPPDATA: home, CODEX_HOME: codex, GIT_ALLOW_PROTOCOL: '', HTTP_PROXY: blocked, HTTPS_PROXY: blocked,
      ALL_PROXY: blocked, NO_PROXY: 'localhost,127.0.0.1,::1', OPENAI_BASE_URL: url, DISABLE_AUTOUPDATER: '1',
      DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', NO_COLOR: '1' })
    const run = new CodexReasoner({ binary, timeout_ms: 40000 })
    const result = await run.run('executor', 'fixture',
      { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
      AbortSignal.timeout(45000), undefined, h.session)
    expect(result.output).toEqual({ ok: true })
    expect(calls).toBe(2)
    expect(existsSync(join(h.session.directory, 'descendant')), receipt).toBe(true)
    expect(h.session.request).not.toHaveBeenCalled()
    h.verified()
  } finally { env.mockRestore(); server.closeAllConnections(); server.close() }
}, 60000)
