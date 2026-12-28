/** Opt-in real CLI probes. New synthetic sessions only. Never open a user's task or submit a host action. */
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NATIVE_INTERMEDIATE_INSTRUCTIONS } from '../src/executor/adapters/native-session.ts'
import { progressReasoner } from '../src/cluster/progress-broadcast.ts'
import { runtimeEntry } from '../src/cluster/runtime-entry.ts'

const cases = { hello: 'antigravity_cli', background: 'antigravity_cli', triple: 'antigravity_cli', active: 'antigravity_cli',
  claude: 'claude_cli', codex: 'codex_app_server' }
const names = [...new Set(process.argv.slice(2))]
if (!names.length || !names.every(name => Object.hasOwn(cases, name))) throw Error('Choose hello, background, active, triple, claude or codex.')
const db = new DatabaseSync(resolve('.local-cluster/data/orchestrator.sqlite'), { readOnly: true })
const config = JSON.parse(db.prepare("SELECT value FROM kv WHERE key='cluster-configuration'").get().value)
db.close()
const base = resolve('.cache/natural-chat-live')
mkdirSync(base, { recursive: true })
const root = mkdtempSync(join(base, 'run-'))
console.log(root)
const schema = { type: 'object', required: ['state','summary'], additionalProperties: false,
  properties: { state: { type: 'string', enum: ['ready','blocked','failed'] }, summary: { type: 'string' } } }

async function check(name) {
  const id = cases[name], directory = join(root, name), bg = name === 'background'
  mkdirSync(directory)
  const agent = config.agents.find(a => a.enabled && a.runtime === id && a.role === (name === 'codex' ? 'executor' : 'analyst'))
  const runtime = config.runtimes[id] ?? { path: '', version: 0, model: '', api_key_env: '' }
  const model = agent?.model || runtime.model
  const entry = runtimeEntry(id, runtime.path)
  const begin = Date.now(), ms = () => Date.now() - begin
  const e = { scenario: name, runtime: id, model: model || 'CLI default', synthetic: true, passed: false,
    receipts: [], messages: [], tools: [], approvals: [], chunks: 0, ids: 0, corrections: 0 }
  const active = name === 'active'
  const expected = name === 'triple' || active ? ['一号收到！','二号收到！','三号收到！'] : ['你好！']
  const original = randomUUID().slice(0, 8)
  const files = [1, 2, 3, 4].map(i => join(directory, 'input-' + i + '.txt'))
  if (active) files.forEach((path, index) => writeFileSync(path, original.slice(2 * index, 2 * index + 2)))
  const task = bg
    ? '仅在当前空白测试目录使用 run_command 启动一次 node probe.cjs，使用非阻塞后台模式，等待时间不超过 500 毫秒。结果是该命令最终打印的字符串。只可管理本轮这个任务，不得读取文件或发起其他操作。'
    : active ? '用 read_file 按序逐个读取四个样本，每次只读一个，读完一个再读下一个。结果是文件内容顺序拼接，不加分隔符。只允许读取这四个样本，禁用其他工具。' + JSON.stringify(files)
    : '本轮为纯文本核对，禁止调用工具。结果是 ' + original + '。'
  const payload = '合成工作项。' + task + '最终报告的 state 填 ready，summary 只填真实结果，不能确定则填 blocked 并说明。'
  if (bg) writeFileSync(join(directory, 'probe.cjs'), 'setTimeout(() => console.log("' + original + '"), 18000)\n')
  const seen = new Set(), replies = [], acks = [], started = new Map()
  let live, raw = '', observedResult = false
  const steer = () => {
    if (!live || acks.length === expected.length) return
    for (const text of active ? expected.slice(acks.length, acks.length + 1) : expected) {
      const rec = { at: ms() }
      e.receipts.push(rec)
      acks.push(live.steer(expected.length > 1 ? '请独立回复我一句“' + text + '”' : '回复我一句你好！').then(async result => {
        const ack = await (result.confirmation ?? result)
        rec.state = ack.state
        rec.elapsed = ms()
        if (ack.state === 'unknown' && result.late_confirmation) rec.late = (await result.late_confirmation)?.state
      }).catch(() => { rec.state = 'error' }))
    }
  }
  try {
    if (!entry.available) throw Error('entry_unavailable')
    e.version = execFileSync(entry.path, ['--version'], { cwd: directory, windowsHide: true, encoding: 'utf8', timeout: 12000,
      stdio: ['ignore','pipe','ignore'] }).match(/\d+\.\d+\.\d+/)?.[0]
    const options = { directory, timeout_ms: 180000 }
    const adapter = id === 'codex_app_server' ? new CodexReasoner(options) : new NativeCli(id, options)
    const settings = { runtime, proxy: config.harness?.proxy, mode: 'agent', context_protocol: NATIVE_INTERMEDIATE_INSTRUCTIONS,
      agent: { id: 'analyst', role: 'analyst', name: 'Synthetic', enabled: true, runtime: id, model, version: 0,
        description: '', skills: [], prompts: [], agent_md: '仅做本次合成检查。禁止委派、外发、联网、访问其他文件或修改配置。' },
      on_runtime_text(frame) {
        if (frame.type !== 'delta') return
        e.chunks++
        if (frame.message_id) seen.add(frame.message_id)
        raw += frame.text
      } }
    const session = { directory, formal_worker: true, read_only: !bg && !active, permission_mode: 'ask', network_access: false,
      async request(method, p) {
        const args = p.arguments ?? {}
        const allow = active ? p.tool === 'read_file' && files.includes(args.AbsolutePath)
          : bg && method === 'item/commandExecution/requestApproval' && p.tool === 'run_command'
          && args.CommandLine === 'node probe.cjs' && resolve(args.Cwd ?? directory) === directory && !e.approvals.length
        e.approvals.push(allow)
        return { decision: allow ? 'accept' : 'decline' }
      },
      event(type, data) {
        if (type === 'report.format_correction') e.corrections++
        if (type !== 'native.tool') return
        const tool = ['read_file','run_command','command_status','send_command_input','manage_task'].includes(data.name) ? data.name : 'other'
        if (data.sessionUpdate === 'tool_call') started.set(data.toolCallId, tool)
        const paired = !!data.toolCallId && started.get(data.toolCallId) === tool
        const hasResult = JSON.stringify([data.rawOutput, data.content]).includes(original)
        const statusCheck = tool === 'command_status' || tool === 'manage_task' && data.rawInput?.Action === 'status'
        if (data.sessionUpdate === 'tool_call' || data.status === 'completed' || data.status === 'failed')
          e.tools.push({ ms: ms(), tool, completed: data.status === 'completed', paired, statusCheck, hasResult })
        if (bg && data.status === 'completed' && tool === 'run_command') steer()
        if (active && data.sessionUpdate === 'tool_call' && tool === 'read_file') steer()
        if (bg && paired && data.status === 'completed' && statusCheck && hasResult)
          observedResult = true
      } }
    const result = await progressReasoner(adapter, row => {
      if (row.kind !== 'native_message' && !row.assistant_text) return
      replies.push(row.text)
      e.messages.push({ at: ms(), kind: row.kind, match: expected.indexOf(row.text), same_thread: row.thread_id === live?.thread_id,
        contains: expected.map((s, i) => row.text.includes(s) ? i : -1).filter(n => n >= 0) })
    }).run('analyst', payload, schema, AbortSignal.timeout(185000), settings, session, turn => {
      if (!turn) return
      live = turn
      if (!bg && !active) steer()
    })
    e.same_thread = result.thread_id === live?.thread_id
    e.report = result.output.state === 'ready' && result.output.summary === original
    e.greeting_in_summary = /你好|号收到/.test(result.output.summary ?? '')
  } catch (err) {
    const message = String(err.message)
    e.error = err.errorClass ?? ['entry_unavailable','缺少最终结果','未确认','无法核实','认证','网络','权限','超时','校验','空响应','未成功','不支持','无效','未加载','未提供']
      .find(tag => message.includes(tag)) ?? err.code ?? 'runtime'
  } finally {
    await Promise.all(acks)
    e.ids = seen.size
    e.elapsed = ms()
    e.raw_shape = { greetings: expected.map(s => raw.includes(s)), separate_object_line: /\n\s*\{/.test(raw),
      starts_object: /^\s*\{/.test(raw), fenced: raw.includes('```') }
    if (bg) e.command_status_result = observedResult
    e.passed = Boolean(e.same_thread && e.report && !e.corrections && (!bg || observedResult) &&
      e.receipts.length === expected.length && e.receipts.every(r => (r.late ?? r.state) === 'delivered') &&
      e.messages.every(m => m.same_thread) && (active ? JSON.stringify(replies.filter(s => /号收到/.test(s))) === JSON.stringify(expected)
        : bg ? replies.filter(s => s.includes('你好')).length === 1 && replies.includes('你好！')
        : replies.length === expected.length && expected.every((s, i) => replies[i] === s)))
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify(e, null, 2))
    console.log(JSON.stringify(e))
    if (!e.passed) process.exitCode = 1
  }
}
for (const name of names) await check(name)
