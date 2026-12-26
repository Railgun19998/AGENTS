import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Store } from '../src/app/store.ts'
import { auxiliaryService, closeAuxiliary } from '../src/cluster/auxiliary.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { enableRuntimePool, runtimePool } from '../src/cluster/runtime-pool.ts'
import { tokenUsage } from '../src/cluster/token-usage.ts'
import * as environment from '../src/executor/adapters/environment-process.ts'

const runtimes = ['codex_app_server', 'antigravity_cli', 'claude_cli'] as const
const identity = () => ({ actor: 'local-owner', idempotency_key: crypto.randomUUID() })
const auditServer = resolve('tests/fixtures/auxiliary-native-server.mjs')
let store: Store, root: string
afterEach(async () => {
  vi.restoreAllMocks()
  await closeAuxiliary(store)
  await runtimePool(store)?.close()
  store.close()
  rmSync(root, { recursive: true, force: true })
})

/** Spy only on process transport. Exercise the real settings, service, adapters, message construction,
 * protocol validators, usage reporters and process cleanup. No installed model CLI can be started. */
function fixture(runtime: typeof runtimes[number], scenario = 'success') {
  root = mkdtempSync(join(tmpdir(), 'agents-native-aux-test-'))
  store = new Store(join(root, 'state.sqlite'))
  const pool = enableRuntimePool(store, 60, 4)
  const launch = environment.spawnEnvironment
  const logs: string[] = [], workspaces: string[] = []
  const spawns = vi.spyOn(environment, 'spawnEnvironment').mockImplementation((binary, args, options, project) => {
    if (binary !== process.execPath || project || typeof options.cwd !== 'string') throw new Error('Only the isolated node fixture is allowed')
    const log = join(root, 'request-' + logs.length + '.jsonl')
    logs.push(log)
    workspaces.push(options.cwd)
    const prefix = scenario === 'tool' && runtime === 'codex_app_server' ? [resolve('tests/fixtures/codex-server.mjs'), 'permission']
      : scenario === 'tool' && runtime === 'antigravity_cli' ? [resolve('tests/fixtures/agy-server.mjs'), 'tool']
        : [auditServer, runtime, scenario, log]
    return launch(process.execPath, [...prefix, ...args], { ...options, env: { SystemRoot: process.env.SystemRoot } })
  })
  const audit = (index: number) => {
    const [capture, ...records] = readFileSync(logs[index]!, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    return { ...capture, packets: records.map(record => record.packet) }
  }
  const settings = new ClusterSettings(store)
  settings.saveRuntime(runtime, { expected_version: 0, path: process.execPath, model: 'runtime-default', api_key_env: '' }, identity())
  const { id, version, ...master } = settings.agents().find(agent => agent.id === 'orchestrator')!
  const item = { id: 'private', name: 'private', content: 'private-skill-or-prompt' }
  settings.saveAgent(id, { ...master, expected_version: version, runtime, model: runtime === 'antigravity_cli' ? '' : 'master-selected',
    agent_md: 'private-master-instructions', skills: [item], prompts: [item] }, identity())
  const { version: revision, ...config } = settings.auxiliary()
  settings.saveAuxiliary({ ...config, expected_version: revision, features: { ...config.features,
    title: { enabled: true, source: 'master', reasoning_effort: '' },
    translation: { enabled: true, source: 'custom', target: { runtime, model: 'standalone' }, reasoning_effort: '' },
  } }, identity())
  const service = auxiliaryService(store, settings)
  const invoke = (feature: 'title' | 'translation', input: string) => service.run(service.resolve(feature)!, {
    scope: JSON.stringify(['owner', 'project', 'work', 'agent']), input, signal: AbortSignal.timeout(8000),
  })
  return { invoke, audit, spawns, workspaces, pool }
}

it.each(runtimes)('keeps master-following and explicit %s auxiliary prompts isolated in real subprocesses', async runtime => {
  const { invoke, audit, spawns, workspaces, pool } = fixture(runtime)
  const first = '检查首条需求的接口配置', second = 'I am checking the configured model.'
  expect(await invoke('title', first)).toBe('辅助模型接入检查')
  expect(await invoke('translation', second)).toBe('辅助模型接入检查')
  const masterModel = runtime === 'antigravity_cli' ? 'runtime-default' : 'master-selected'
  expect(spawns).toHaveBeenCalledTimes(2)
  for (const [index, input, model] of [[0, first, masterModel], [1, second, 'standalone']] as const) {
    const capture = audit(index)
    const { args, packets } = capture
    const flag = (key: string) => args[args.indexOf(key) + 1]
    const serialized = JSON.stringify(capture)
    expect(serialized).not.toContain(index === 0 ? second : first)
    expect(serialized).not.toMatch(/private-master-instructions|private-skill-or-prompt|本次身份|宿主结构化动作|execution_grant|agent\.md|thread\/resume|--resume|--conversation/)
    expect(serialized).toContain(index === 0 ? '中文会话标题' : '忠实翻译')
    if (runtime === 'codex_app_server') {
      expect(args).toEqual(expect.arrayContaining(['app-server', '--stdio', 'features.hooks=false', 'notify=[]']))
      expect(packets.map((row: any) => row.method)).toEqual(['initialize', 'initialized', 'config/read', 'thread/start', 'turn/start'])
      expect(packets[3].params).toMatchObject({ model, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never',
        config: { web_search: 'disabled', project_doc_max_bytes: 0, notify: [], mcp_servers: { configured: { enabled: false } },
          plugins: { inherited: { enabled: false }, _default: { enabled: false } },
          features: { shell_tool: false, apply_patch_freeform: false, multi_agent: false, apps: false, code_mode: false, hooks: false, view_image_tool: false } } })
      expect(packets[4].params).toMatchObject({ input: [{ type: 'text', text: input }], sandboxPolicy: { type: 'readOnly', networkAccess: false },
        approvalPolicy: 'never', outputSchema: { properties: { text: { type: 'string' } } } })
    } else {
      expect(flag('--model')).toBe(model)
      expect(args).toContain('--disable-slash-commands')
      expect(packets).toHaveLength(1)
      expect(packets[0].message.content).toBe(input)
      const policy = JSON.parse(flag('--settings'))
      if (runtime === 'antigravity_cli') {
        expect(flag('--agent')).toBe('cluster-text')
        expect(policy).toMatchObject({ toolPermission: 'strict', permissions: { deny: expect.arrayContaining([
          'read_file(*)', 'write_file(*)', 'command(*)', 'unsandboxed(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)',
        ]) } })
        expect(capture.schema).toMatchObject({ properties: { text: { type: 'string' } } })
        for (const required of ['excludeDefaultComponents: true', 'tools: [finish]', 'inheritMcp: false', 'commandExecutionPolicy: off'])
          expect(capture.profile).toContain(required)
        expect(existsSync(flag('--add-dir'))).toBe(false)
      } else {
        expect(args).toEqual(expect.arrayContaining(['--system-prompt', '--no-session-persistence', '--strict-mcp-config', '--no-chrome', '--setting-sources=']))
        expect(args).not.toContain('--append-system-prompt')
        expect(flag('--permission-mode')).toBe('dontAsk')
        expect(flag('--tools')).toBe('')
        expect(JSON.parse(flag('--mcp-config'))).toEqual({ mcpServers: {} })
        expect(policy).toMatchObject({ disableAllHooks: true, autoMemoryEnabled: false })
        expect(JSON.parse(flag('--json-schema'))).toMatchObject({ properties: { text: { type: 'string' } } })
      }
    }
  }
  expect(new Set(workspaces).size).toBe(2)
  expect(workspaces.some(path => existsSync(path))).toBe(false)
  expect(pool.usage).toEqual({ started: 0, reused: 0 })
  expect(store.keys('cluster-runtime-session:')).toEqual([])
  expect(store.keys('cluster-token-call:')).toEqual([])
  const report = tokenUsage(store)
  expect(report.auxiliary).toHaveLength(2)
  expect(report.auxiliary).toEqual(expect.arrayContaining([['title', masterModel], ['translation', 'standalone']].map(([feature, model]) =>
    expect.objectContaining({ feature, model, runtime, calls: 1, successes: 1, failures: 0, input_tokens: 25, output_tokens: 5, cached_input_tokens: 3 }))))
}, 15000)

it.each([
  ['codex_app_server', 'tool'], ['antigravity_cli', 'tool'], ['claude_cli', 'tool'],
  ['codex_app_server', 'tool-final'], ['codex_app_server', 'tool-item'], ['claude_cli', 'no-init'], ['claude_cli', 'duplicate-init'],
  ['codex_app_server', 'malformed'], ['antigravity_cli', 'malformed'], ['claude_cli', 'malformed'],
] as const)('rejects %s %s without format repair, session reuse or tool dispatch', async (runtime, scenario) => {
  const { invoke, spawns, workspaces } = fixture(runtime, scenario)
  await expect(invoke('title', '测试未授权工具或协议异常')).rejects.toThrow()
  expect(spawns).toHaveBeenCalledOnce()
  expect(workspaces.some(path => existsSync(path))).toBe(false)
  expect(store.keys('cluster-runtime-session:')).toEqual([])
  expect(tokenUsage(store).auxiliary).toMatchObject([{ runtime, feature: 'title', calls: 1, failures: 1, successes: 0 }])
}, 12000)
