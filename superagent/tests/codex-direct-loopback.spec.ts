/** Explicit Windows opt-in. Real App Server and sandbox, synthetic local Responses
 * and approval decisions. No inherited account, external model or device access. */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'

const binary = process.env.AGENTS_CODEX_LOOPBACK_BINARY
const conda = process.env.AGENTS_CODEX_LOOPBACK_CONDA
const prefix = process.env.AGENTS_CODEX_LOOPBACK_PREFIX
const fixtureFiles = ['artifacts/device/first.md', 'tests/example.py']
const quote = (path: string) => "'" + path.replaceAll("'", "''") + "'"

it.skipIf(!binary || process.platform !== 'win32').each(conda && prefix ? ['local', 'conda'] : ['local'])(
  'restores a direct worker with mixed grants in a new Codex process (%s)', async kind => {
  if (!binary || !isAbsolute(binary) || basename(binary).toLowerCase() !== 'codex.exe') throw Error('expected an absolute path to codex.exe')
  const cache = resolve('.cache')
  mkdirSync(cache, { recursive: true })
  const root = mkdtempSync(join(cache, 'codex-direct-'))
  const environment = kind === 'conda' ? { kind, executable: conda, prefix } : { kind }
  const project = join(root, 'project'), deploy = join(project, 'deploy'), service = join(project, 'server')
  const home = join(root, 'home'), codex = join(root, 'codex'), tmp = join(root, 'tmp')
  const appdata = join(root, 'data'), local = join(root, 'local'), sibling = join(project, 'tests', 'sibling.py')
  let requests = 0, protocolError: unknown
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/v1/responses') { res.writeHead(404).end(); return }
      if (req.headers.authorization || requests >= 10) throw Error('unexpected provider request')
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      const names = body.tools.map((t: { name: string }) => t.name)
      for (const name of ['agents_read_text', 'agents_write_text', 'agents_edit_text']) expect(names).toContain(name)
      const n = requests++, pass = Math.floor(n / 5), step = n % 5
      const shell = names.includes('shell_command') ? 'shell_command' : 'exec_command'
      const execute = (command: string, extra = {}) => ({ name: shell, arguments: JSON.stringify({
        ...shell === 'shell_command' ? { command } : { cmd: command }, login: false, ...extra,
      }) })
      const state = join(deploy, '.p72-local')
      const actions = [
        { name: 'agents_write_text', arguments: JSON.stringify({ file_path: fixtureFiles[pass], content: 'binding-' + pass }) },
        execute([
          "$ErrorActionPreference = 'Stop'",
          "if ($env:TEMP -ne $env:TMP -or $env:TEMP -ne $env:TMPDIR) { throw 'temp mismatch' }",
          'New-Item -ItemType Directory -Force -Path ' + quote(state) + ' | Out-Null',
          "$log = Join-Path $env:TEMP 'adb.log'",
          'Set-Content -LiteralPath $log -Value mock-' + pass,
          'Copy-Item -LiteralPath $log -Destination ' + quote(join(state, 'log-' + pass)),
          'Set-Content -LiteralPath ' + quote(join(service, 'marker-' + pass)) + ' -Value $env:TEMP',
        ].join('\n')),
        execute('Set-Content -ErrorAction Stop -LiteralPath ' + quote(sibling) + ' -Value forbidden'),
        execute('Set-Content -ErrorAction Stop -LiteralPath ' + quote(sibling) + ' -Value escalated',
          { sandbox_permissions: 'require_escalated', justification: 'Fixture requests a denied write outside its grants' }),
      ]
      const action = actions[step]
      const id = 'response_' + n
      const item = action ? { id: 'fc_' + n, type: 'function_call', call_id: 'call_' + n, ...action } :
        { id: 'msg_' + n, type: 'message', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text: '{"ok":true}', annotations: [] }] }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const send = (type: string, payload: object) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n')
      send('response.created', { response: { id, status: 'in_progress' } })
      send('response.output_item.added', { output_index: 0, item: action ? item : { ...item, content: [] } })
      if (!action) send('response.output_text.delta', { item_id: item.id, content_index: 0, output_index: 0, delta: '{"ok":true}' })
      send('response.output_item.done', { output_index: 0, item })
      send('response.completed', { response: { id, status: 'completed', output: [item] } })
      res.end()
    } catch (error) {
      protocolError ??= error
      res.writeHead(400).end()
    }
  })
  try {
    for (const dir of [project, deploy, service, dirname(sibling), home, codex, tmp, appdata, local]) mkdirSync(dir)
    writeFileSync(sibling, 'original')
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('loopback unavailable')
    const url = 'http://127.0.0.1:' + address.port + '/v1', blocked = 'http://127.0.0.1:1'
    writeFileSync(join(codex, 'config.toml'), [
      'model_provider = "offline"', 'model = "gpt-5.4"', 'check_for_update_on_startup = false',
      'web_search = "disabled"', '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
      '[model_providers.offline]', 'name = "offline"', 'base_url = "' + url + '"', 'wire_api = "responses"',
      'requires_openai_auth = false', 'supports_websockets = false', 'stream_max_retries = 0', 'request_max_retries = 0',
    ].join('\n'))
    const adapter = pathToFileURL(resolve('src/executor/adapters/codex-reasoner.ts')).href
    const run = async (pass: number, thread?: string) => {
      // A new Node process also discards all host closures, not only App Server's resident connection.
      const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '--eval', `
        import { CodexReasoner } from ${JSON.stringify(adapter)}
        const approvals = [], exits = [], resources = [], sandboxes = [], commands = []
        const result = await new CodexReasoner({ binary: ${JSON.stringify(binary)}, timeout_ms: 40000 }).run('executor',
          'fixture ${pass}', { type:'object', properties:{ok:{type:'boolean'}}, required:['ok'],additionalProperties:false },
          AbortSignal.timeout(45000), undefined, {
            directory: process.cwd(), environment: ${JSON.stringify(environment)}, resourceBoundary: 'workspace', no_subagents: true, read_only: false,
            direct_workspace: true, formal_worker: true, permission_mode: 'auto', host_review: true, network_access: true,
            resourcePaths: ['deploy','server','tests/example.py','artifacts/device'], resumed_thread: ${JSON.stringify(thread)},
            assertWork() {}, resource: async e => { if (e.phase === 'acquire') resources.push(e.paths) },
            async request(method, params) {
              if (params.tool === 'codex_command') commands.push({
                method, cwd: params.cwd, command: params.command, item: params.itemId, id: params.native_request_id,
                thread: params.threadId, turn: params.turnId, accepts: params.availableDecisions == null || params.availableDecisions.includes('accept'),
              })
              const allow = method === 'item/fileChange/requestApproval' && params.tool === 'write' &&
                params.arguments.file_path === ${JSON.stringify(fixtureFiles[pass])}
              approvals.push([params.tool, allow])
              return {decision:allow ? 'accept' : 'decline'}
            },
            event(type, data) {
              if (type === 'session.permissions') sandboxes.push(data.sandbox)
              if (type === 'item/completed' && data.item?.type === 'commandExecution') exits.push(data.item.exitCode)
            },
          })
        console.log(JSON.stringify({result,approvals,exits,resources,sandboxes,commands}))
      `], { cwd: project, windowsHide: true, timeout: 55000, env: {
        SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive, ComSpec: process.env.ComSpec, PATH: process.env.PATH,
        USERPROFILE: home, HOME: home, TMP: tmp, TEMP: tmp, TMPDIR: tmp, APPDATA: appdata, LOCALAPPDATA: local, CODEX_HOME: codex,
        GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
        HTTP_PROXY: blocked, HTTPS_PROXY: blocked, ALL_PROXY: blocked, NO_PROXY: 'localhost,127.0.0.1,::1',
        OPENAI_BASE_URL: url, DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', NO_COLOR: '1',
      } })
      let output = '', stderr = ''
      child.stdout.on('data', chunk => { output += chunk })
      child.stderr.on('data', chunk => { stderr += chunk })
      const [code] = await once(child, 'close')
      if (protocolError) throw protocolError
      expect(code, stderr).toBe(0)
      return JSON.parse(output.trim())
    }
    const first = await run(0)
    const second = await run(1, first.result.thread_id)
    expect(requests).toBe(10)
    expect(first.result.thread_id).toBeTruthy()
    expect(second.result.thread_id).toBe(first.result.thread_id)
    expect(first.result.turn_id).toBeTruthy()
    expect(second.result.turn_id).toBeTruthy()
    expect(second.result.turn_id).not.toBe(first.result.turn_id)
    const privateTemps = new Set<string>()
    for (const [pass, entry] of [first, second].entries()) {
      expect(entry.result.output).toEqual({ ok: true })
      expect(entry.sandboxes).toEqual(['workspace-write'])
      expect(entry.approvals).toContainEqual(['write', true])
      expect(entry.approvals).toContainEqual(['codex_command', false])
      expect(entry.commands).toEqual([{ method: 'item/commandExecution/requestApproval', cwd: deploy, command: expect.stringContaining('escalated'),
        item: expect.any(String), id: expect.any(String), thread: entry.result.thread_id, turn: entry.result.turn_id, accepts: true }])
      expect(entry.resources).toEqual([[fixtureFiles[pass]]])
      expect(entry.exits.slice(0, 2)).toEqual([0, 1])
      expect(readFileSync(join(project, fixtureFiles[pass]!), 'utf8')).toBe('binding-' + pass)
      expect(readFileSync(join(deploy, '.p72-local', 'log-' + pass), 'utf8').trim()).toBe('mock-' + pass)
      const temp = readFileSync(join(service, 'marker-' + pass), 'utf8').trim()
      expect(dirname(temp)).toBe(tmp)
      expect(existsSync(temp)).toBe(false)
      privateTemps.add(temp)
    }
    expect(privateTemps.size).toBe(2)
    expect(existsSync(join(tmp, 'adb.log'))).toBe(false)
    expect(readFileSync(sibling, 'utf8')).toBe('original')
  } finally {
    server.closeAllConnections()
    server.close()
    if (dirname(resolve(root)) !== cache || !basename(root).startsWith('codex-direct-')) throw Error('unexpected test root')
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}, 125000)
