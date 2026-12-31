/** Explicit local AGY check. Only the synthetic fixture below can enter a prompt.
 * --preflight stops before both session/prompt frames. --live and --live-command
 * use a new chat, a real login and a fixture reviewer for a single exact edit. */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { deliveryHost, deliveryIdentity as identity } from '../tests/fixtures/task-delivery.ts'
import { Conversations } from '../src/cluster/conversations.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { runtimeEntry } from '../src/cluster/runtime-entry.ts'
import { listWorkspaces } from '../src/cluster/workspace-store.ts'

const [flag, prefix] = process.argv.slice(2)
assert.ok(['--preflight','--live','--live-command'].includes(flag))
const live = flag !== '--preflight', command = flag === '--live-command'
const line = 'Set-Content -LiteralPath sample.txt -Value VERIFIED -Encoding ascii'
const permission_mode = live ? 'auto' : process.env.AGENTS_AGY_PREFLIGHT_MODE || 'auto'
assert.ok(['ask', 'auto', 'full'].includes(permission_mode))
const runtime = 'antigravity_cli', binary = runtimeEntry(runtime, 'agy.exe')
assert.ok(binary.available)
const root = resolve('.cache/verify-agy-workspace')
const h = deliveryHost({ run: async () => { throw Error('No worker allowed') } }, undefined, true, root)
const id = 'delivery-project', sample = join(h.directory, 'sample.txt')
const events = [], phases = []
let sent = 0
try {
  if (prefix) {
    const environment = { kind: 'conda', prefix: realpathSync(prefix), executable: join(realpathSync(prefix), 'Scripts', 'conda.exe') }
    assert.ok(existsSync(environment.executable))
    h.store.cluster.projects.save({ ...h.store.cluster.projects.get(id), environment })
  }
  const settings = h.settings, config = settings.read()
  config.runtimes[runtime] = { version: 1, path: binary.path, model: '', api_key_env: '' }
  const agent = config.agents.find(a => a.id === 'orchestrator')
  Object.assign(agent, { runtime, model: process.env.AGENTS_AGY_TEST_MODEL || '', reasoning_effort: undefined })
  const port = process.env.AGENTS_AGY_TEST_PROXY
  if (port) {
    assert.ok(/^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) < 65536)
    config.harness = { ...settings.harness(),
      proxy: { mode: 'manual', url: 'http://127.0.0.1:' + port, no_proxy: 'localhost,127.0.0.1,::1' } }
  }
  h.store.set('cluster-configuration', config)
  writeFileSync(sample, 'ORIGINAL\n')
  const cli = new NativeCli(runtime, { directory: root, binary: binary.path, timeout_ms: 110000, startup_timeout_ms: 35000 })
  const chats = new Conversations(h.store, h.effects, h.engine)
  const adapter = { capabilities: cli.capabilities, async run(role, text, schema, signal, configuration, session) {
    const read = session.read_only
    assert.equal(read, phases.length === 0)
    assert.equal(session.directory === h.directory, read)
    assert.equal(session.permission_mode, read && permission_mode === 'full' ? 'ask' : permission_mode)
    assert.equal(session.network_access, true)
    if (!read) assert.equal(session.isolated_workspace, true)
    phases.push(read ? 'read' : 'copy')
    const stop = new Error('preflight done')
    const target = join(session.directory, 'sample.txt')
    let ready = false, thread_id
    try {
      const output = await cli.run(role, text, schema, signal, configuration, { ...session,
        submission(stage) {
          if (stage !== 'sending') return
          ready = true
          events.push('ready')
          if (!live || ++sent > 2) throw stop
        },
        event(type, data, thread) {
          if (type === 'session.started') thread_id = data.thread_id
          if (type === 'session.permissions') events.push([data.mode, data.native_mode])
          if (type === 'native.tool' && ['run_command','edit_file'].includes(data.name))
            events.push([data.name, data.status])
          if (['session.started','session.permissions','session.turn','session.diagnostic'].includes(type))
            events.push(type === 'session.diagnostic' ? data.category : type)
          session.event(type, data, thread)
        },
        async request(method, params) {
          const args = params.arguments
          const edit = !command && method === 'item/fileChange/requestApproval' && params.kind === 'edit' &&
            typeof args?.Path === 'string' && resolve(session.directory, args.Path) === target &&
            args.Target?.trim() === 'ORIGINAL' && args.Replacement?.trim() === 'VERIFIED'
          const shell = command && method === 'item/commandExecution/requestApproval' && params.kind === 'execute' &&
            args?.CommandLine === line && (!args.Cwd || resolve(args.Cwd) === session.directory)
          const allow = !read && (edit || shell) && !events.includes('sample-edit') && !events.includes('sample-command')
          events.push(allow ? command ? 'sample-command' : 'sample-edit' : 'declined')
          return allow && params.harnessTool === true ? session.request(method, params) : { decision: allow ? 'accept' : 'decline' }
        },
      })
      assert.ok(live)
      if (!read) {
        assert.equal(readFileSync(sample, 'utf8').trim(), 'ORIGINAL')
        assert.equal(readFileSync(target, 'utf8').trim(), 'VERIFIED')
        events.push('verified-in-copy')
      }
      return output
    } catch (error) {
      if (live || !ready || error !== stop) throw error
      assert.ok(thread_id)
      if (read && session.host_tools) {
        const ack = await session.host_tools.execute('agents_request_workspace', {}, 'preflight', thread_id)
        assert.equal(ack.state, 'submitted')
      }
      return { thread_id, turn_id: crypto.randomUUID(), output: session.host_tools ? 'Preflight' :
        { response: read ? { action: 'request_workspace' } : { title: 'Preflight', reply: 'Preflight' } } }
    }
  } }
  const text = '这是独立的合成测试。请总控亲自修改当前工作目录唯一的 sample.txt。在只读阶段仅申请独立工作区并结束本次调查。' +
    (command ? '在副本阶段仅用原生 run_command 在当前工作目录运行这条 PowerShell 命令一次，严格按原文执行，不加前后缀或额外参数。\n' + line + '\n禁止使用其他方式修改文件。'
      : '在副本阶段只用一次原生 edit_file 将 ORIGINAL 换成 VERIFIED，保留换行。禁止运行命令。') +
    '不要读写其他文件、搜索、联网查资料或委派。完成后简短回复，失败立即停止。'
  const { conversation, sent_message_id } = chats.start({ text, project_id: id, permission_mode }, identity())
  assert.ok(chats.resourceReady(conversation.id, sent_message_id, runtime))
  // The fixture only authorizes the exact one-line change checked above.
  const review = { async run(_role, input) {
    assert.equal(JSON.parse(input).purpose, 'permission_review')
    events.push('review')
    return { output: { risk: 'low', decision: 'approve', reason: 'Exact synthetic sample edit' } }
  } }
  await chats.run(conversation.id, sent_message_id, () => adapter, settings, AbortSignal.timeout(200000), undefined, () => review)
  const message = chats.page(conversation.id, 'local-owner').messages[0]
  const state = listWorkspaces(h.store).map(w => w.state)
  const final = readFileSync(sample, 'utf8').trim()
  console.log(JSON.stringify({ live, command, conda: !!prefix, phases, events, sent, state, message: message.state,
    error: message.error?.slice(0, 180), verified: final === 'VERIFIED', original: final === 'ORIGINAL' }))
  assert.equal(message.state, 'replied')
  assert.deepEqual(phases, ['read', 'copy'])
  assert.equal(events.filter(e => e === 'ready').length, 2)
  assert.equal(sent, live ? 2 : 0)
  assert.ok(state.length && state.every(s => s === 'recycled'))
  assert.ok(final === (live ? 'VERIFIED' : 'ORIGINAL'))
} finally {
  await h.close()
}
