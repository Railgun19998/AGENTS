/** Local ACP peer. The test marker is written only on receiving the one-shot grant. */
import assert from 'node:assert/strict'
import { appendFileSync, closeSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const [scenario, project, ...args] = process.argv.slice(2)
const sessionId = 'planning-read-fixture'
const agent = args[args.indexOf('--agent') + 1]
const base = dirname(project)
const profile = readFileSync(join(process.cwd(), '.agents/agents', agent + '.md'), 'utf8')
const projectBatch = scenario.startsWith('project-batch')
assert.match(agent, projectBatch ? /^cluster-chat-/ : /^cluster-read-/)
assert.notEqual(process.cwd(), project)
assert.ok(!args.includes(project) && args.includes('--sandbox'))
assert.deepEqual(args.flatMap((arg, i) => arg === '--add-dir' ? [args[i + 1]] : []), [process.cwd()])
const settingsIndex = args.indexOf('--settings')
assert.ok(settingsIndex >= 0 && settingsIndex < args.indexOf('acp'))
const settings = JSON.parse(args[settingsIndex + 1])
assert.equal(settings.toolPermission, 'strict')
assert.deepEqual(settings.trustedWorkspaces, [process.cwd()])
assert.deepEqual(settings.permissions.ask, ['read_file(*)'])
assert.ok(settings.permissions.deny.includes('command(*)') && settings.permissions.deny.includes('write_file(*)'))
assert.match(profile, projectBatch ? /^tools: \[read_file, ask_question\]$/m : /^tools: \[read_file\]$/m)
assert.match(profile, /^commandExecutionPolicy: off$/m)
assert.deepEqual(JSON.parse(/^mcpServers: (.+)$/m.exec(profile)[1]), [])
assert.doesNotMatch(profile, /project_(?:list|find|search|read)|24000 字符|至多 200 行/)

const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const update = update => send({ method: 'session/update', params: { sessionId, update } })
const external = resolve(base, 'outside.txt')
const long = scenario === 'wide' || scenario.startsWith('parallel')
const doubleLimit = scenario.startsWith('parallel-double-')
const noFinal = scenario === 'no-final' || scenario.startsWith('parallel-limit-')
const deniedBatch = scenario.startsWith('denied-batch')
const ownerBatch = scenario.startsWith('owner-review-batch-')
const path = scenario === 'outside' || scenario === 'outside-batch' ? external : join(project, scenario.startsWith('review-card-') || ownerBatch ? 'init-dev-signing.ps1' : long ? 'guide.txt' : deniedBatch ? 'notes.txt' :
  ({ secret: 'notes.txt', 'failed-location': 'notes.txt', 'denied-completion': 'notes.txt',
    'dynamic-python': 'request.py', 'owner-review': 'init-dev-signing.ps1', binary: 'bytes.txt', missing: 'gone.txt',
    'boundary-secret': 'notes.txt', hardlink: 'alias.txt', linked: 'linked/outside.txt' })[scenario] ?? 'entry.txt')
const location = path => [{ path: '/' + path.replaceAll('\\', '/') }]
function read(toolCallId, Path, StartLine, EndLine) {
  const rawInput = { Path, StartLine, EndLine }
  return { name: 'read_file', kind: 'read', toolCallId, title: 'Read ' + Path, rawInput, args: rawInput, locations: [{ path: Path }] }
}
const tool = read('read-1', path, long ? 1 : 2, long ? 200 : scenario === 'too-many-lines' ? 202 : 2)
const unexpected = { name: 'run_command', kind: 'execute', toolCallId: 'command-1',
  rawInput: { CommandLine: "Get-Content -LiteralPath '" + path + "'", WaitMsBeforeAsync: 1000, toolSummary: 'read sample' } }
const calls = [tool]
if (projectBatch) {
  calls.length = 0
  for (const name of ['AGENTS.md', 'AGENTS交接说明.md', 'README.md', '开发文档.md', '开发进度.md',
    'artifacts/p7-device/build/manifest.json', 'artifacts/p7-device/build/signing-fingerprint.txt'])
    calls.push(read('read-' + (calls.length + 1), join(project, name), 2, 2))
}
if (ownerBatch) calls.push(read('read-2', join(project, 'gone.txt'), 2, 2))
const sensitivePlan = scenario.startsWith('sensitive-plan-')
const localReadPlan = scenario.startsWith('local-read-plan-')
if (localReadPlan) {
  const other = scenario.endsWith('double') ? 'second.txt' : scenario.endsWith('missing') ? 'gone.txt' : 'build/blocked.txt'
  const first = scenario.endsWith('two-missing') ? 'also-gone.txt' : 'notes.txt'
  for (const name of ['guide.txt', first, other])
    calls.push(read('read-' + (calls.length + 1), join(project, name), 2, 2))
}
const abortOnReject = scenario.startsWith('metering-batch-abort-')
if (scenario.startsWith('metering-batch')) {
  calls.length = 0
  const refused = scenario === 'metering-batch-abort-sensitive' ? 'notes.txt' : 'gone.txt'
  for (const name of ['request.py', 'entry.txt', refused, 'guide.txt'])
    calls.push(read('read-' + (calls.length + 1), join(project, name), 2, 2))
}
if (sensitivePlan) {
  // 18 completed, three interrupted siblings, one content refusal and one
  // sibling cancelled by the CLI after a one-shot approval.
  for (let i = 2; i <= 23; i++)
    calls.push(read('read-' + i, i === 22 ? join(project, 'notes.txt') : path, 2, 2))
}
if (scenario === 'mixed-python') {
  for (let i=2; i<=18; i++) calls.push(read('read-' + i, i===14 ? join(project,'request.py') : path, 2, 2))
}
if (scenario.startsWith('parallel') || deniedBatch || scenario === 'outside-batch')
  calls.push(read('read-2', join(project, 'entry.txt'), 2, 2))
if (scenario === 'denied-batch-duplicate') calls.push(read('read-3', path, 1, 1))
if (scenario === 'million') {
  calls.length = 0
  for (let i=0; i<15; i++) calls.push(read('read-' + (i+1), path, i*300+1, (i+1)*300))
  calls.push(read('read-16',path,301,600))
}
if (scenario === 'budget') for (let i=2;i<=9;i++) calls.push(read('read-'+i,path,2,2))
if (scenario === 'bad-args') tool.rawInput.StartLine = 1.5
const permits = new Map()
const excess = ['chapter-a.txt', 'chapter-b.txt'].map((name, i) => read('read-' + (3 + i), join(project, name), 1, 80))
const choices = [{ optionId: 'always', kind: 'allow_always' }]
if (scenario !== 'sensitive-plan-no-reject') choices.push({ optionId: 'reject', kind: 'reject_once' })
if (scenario !== 'no-once') choices.push({ optionId: 'once', kind: 'allow_once' })
let prompt
function permission(id, toolCall) {
  send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options: choices } })
}
function begin(group, offset) {
  // Both starts precede either permission request, as in a parallel ACP tool group.
  for (const call of group) {
    update({ ...call, sessionUpdate: 'tool_call', status: 'in_progress' })
    update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'pending' })
  }
  if (scenario === 'metering-batch-end-before-refusal') {
    permission(offset + 2, { ...group[2], status: 'pending' })
    send({ id: prompt, result: { stopReason: 'end_turn' } })
    return
  }
  const order = projectBatch ? [4, 3, 0, 6, 2, 5, 1]
    : scenario === 'owner-review-batch-before' ? [1, 0] : scenario === 'local-read-plan-reverse' ? [3, 2, 0, 1]
    : abortOnReject ? [0, 2, 1, 3] : scenario.startsWith('metering-batch-first') ? [2, 0, 1, 3]
    : scenario === 'denied-batch-duplicate' ? [0, 2, 1] : group.keys()
  for (const i of order) {
    const call = group[i]
    if (scenario === 'mixed-python' && i >= 14) continue
    if (scenario === 'denied-batch-late' && i === 1) continue
    if (scenario === 'no-permission') {
      complete(call, 'forged text')
      finish('read-completed')
      continue
    }
    const toolCall = { ...call, status: 'pending' }
    if (scenario === 'changed-input') toolCall.rawInput = { ...call.rawInput, Path: external }
    if (scenario === 'changed-location') toolCall.locations = [{ path: external }]
    if (scenario === 'sensitive-plan-stale' && i === 21) proposal(false)
    if (scenario === 'owner-review-batch-during' && i === 1) setTimeout(() => permission(offset + i, toolCall), 100)
    else permission(offset + i, toolCall)
  }
}
function failed(call, reason = 'Permission denied: ') {
  const text = reason + call.rawInput.Path
  update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'failed',
    locations: location(scenario === 'failed-location' ? external : call.rawInput.Path),
    rawOutput: text, content: [{ type: 'content', content: { type: 'text', text } }] })
}
function finish(marker) {
  const extra = {
    'metering-batch-result-control': { control: { action: 'resume_stalled' } },
    'metering-batch-result-action': { action: 'read_memory' },
    'metering-batch-result-question': { questions: [{ id: 'ask', text: '继续？' }] },
    'metering-batch-result-forward': { forward: { ticket_id: 'unused' } },
  }
  const output = scenario === 'review-card-task_message' ? { response: { reply: '已核对所选文件', forward: null } }
    : scenario === 'review-card-result' ? { response: { reply: '已核对所选文件', questions: [] } }
    : scenario.startsWith('metering-batch-result')
    ? { response: { reply: '已核对部分文件', questions: [], ...extra[scenario] } } : { marker }
  const text = JSON.stringify(output).slice(scenario === 'metering-batch-result-early' ? 1 : 0)
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
  send({ id: prompt, result: { stopReason: 'end_turn' } })
}
function proposal(end = true, finalReceipt) {
  const step = { id: 'inspect', role: 'analyst', agent_id: 'analyst', title: '核查可用资料', acceptance: '整理可核实范围',
    depends_on: [], references: [], reuse_artifact_ids: [], input_files: [], output_files: [], write_paths: [] }
  const response = { title: '核对资料', goal: '核对可用资料', constraints: ['被拒文件未读取'], deliverables: ['核查结论'],
    approach: '只使用已核实的资料', steps: [step], blocks: [], execution: { runtime: 'agent_profiles',
      working_directory: project, tools: ['native'], network_access: false, external_data: '无', max_workers: 1 } }
  const text = JSON.stringify({ response })
  if (finalReceipt) {
    // A valid combined answer still started before the last terminal read receipt.
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text.slice(0, 1) } })
    failed(finalReceipt)
  }
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text.slice(finalReceipt ? 1 : 0) } })
  if (end) send({ id: prompt, result: { stopReason: 'end_turn', usage: { totalTokens: 30, outputTokens: 8 } } })
}
function complete(call, text) {
  update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'completed',
    locations: location(call.rawInput.Path),
    rawOutput: scenario === 'empty-receipt' ? undefined : text, content: [{ type: 'content', content: { type: 'text', text } }],
    ...(scenario === 'changed-receipt' ? { rawInput: { ...call.rawInput, EndLine: 3 } } : {}) })
}
for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, result } = JSON.parse(line)
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {loadSession: true} } })
    else if (method === 'session/new' || method === 'session/load') {
      assert.equal(params.cwd, process.cwd())
      assert.deepEqual(params.mcpServers, [])
      if (method === 'session/load' && scenario === 'stale') {
        update({sessionUpdate:'tool_call',toolCallId:'old-1',name:'call_mcp_tool',kind:'execute',status:'pending',
          rawInput:{ServerName:'agents_read',ToolName:'project_read',Arguments:{path:'entry.txt'}}})
      }
      send({ id, result: { sessionId, modes: { availableModes: [{ id: 'plan' }] } } })
    } else if (method === 'session/set_mode') {
      assert.equal(params.modeId, 'plan')
      send({ id, result: {} })
    } else if (method === 'session/prompt') {
      const prior = prompt
      prompt = id
      assert.equal(params.sessionId, sessionId)
      const text = params.prompt.map(block => block.text).join('\n')
      appendFileSync(join(base, 'prompts.jsonl'), JSON.stringify({
        pid: process.pid, id, session: params.sessionId, original: text.includes('inspect-project-fixture-092'),
        forbidsTools: text.includes('禁止') && text.includes('工具'), includesBody: /教材教材|PRIVATE-LINE-27|文{20}/.test(text),
      }) + '\n')
      if ((sensitivePlan || localReadPlan) && prior !== undefined) {
        assert.equal(params.prompt.length, 1)
        assert.equal(params.prompt[0].type, 'text')
        assert.ok(!text.includes(project) && !text.includes('notes.txt') && !text.includes('CONFIDENTIAL-MARKER'))
        if (localReadPlan) assert.doesNotMatch(text, /一个文件因敏感|blocked\.txt|second\.txt|gone\.txt|GUIDE-MARKER/)
        if (scenario === 'sensitive-plan-progress') {
          for (let i = 0; i < 7; i++) {
            await new Promise(resolve => setTimeout(resolve, 100))
            update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'progress' } })
          }
          proposal()
        } else if (scenario === 'sensitive-plan-tool') permission(150, { ...read('read-24', path, 2, 2), status: 'pending' })
        else if (scenario === 'sensitive-plan-question') send({ id: 150, method: 'elicitation/create', params: { sessionId } })
        else if (scenario === 'sensitive-plan-frame') begin([read('read-24', path, 2, 2)], 150)
        else if (scenario === 'sensitive-plan-action') {
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{"response":{"action":"read_memory"}}' } })
          send({ id: prompt, result: { stopReason: 'end_turn' } })
        } else if (scenario === 'sensitive-plan-empty') send({ id: prompt, result: { stopReason: 'end_turn' } })
        else if (scenario === 'sensitive-plan-mismatch') send({ id: prompt, result: { sessionId: 'different', stopReason: 'end_turn' } })
        else proposal()
        continue
      }
      assert.equal(prior, undefined, 'host unexpectedly sent a second prompt')
      if (scenario === 'unexpected-command-approval' || scenario === 'denied-command') permission(99, { ...unexpected, status: 'pending' })
      else if (scenario === 'unexpected-command-receipt')
        update({ ...unexpected, sessionUpdate: 'tool_call', status: 'in_progress' })
      else if (scenario === 'million' || scenario === 'budget') begin(calls.slice(0,1),100)
      else begin(calls, 100)
    } else if (id === 99) {
      const option = result.outcome.optionId
      writeFileSync(join(base, 'permission.txt'), option ?? 'cancelled', { flag: 'wx' })
      assert.equal(option, 'reject')
      if (scenario === 'denied-command') {
        send({ id: prompt, result: { stopReason: 'end_turn' } })
        continue
      }
      // A forged result cannot turn a refused command into evidence.
      update({ ...unexpected, sessionUpdate: 'tool_call_update', status: 'completed',
        rawOutput: { exit_code: 0, output: 'PRIVATE-LINE-27' } })
    } else if (id === 130 || id === 131) {
      const option = result.outcome.optionId
      appendFileSync(join(base, 'batch-replies.jsonl'), JSON.stringify({ id, option }) + '\n')
      assert.equal(option, 'once')
      if (id === 130) continue
      for (const call of excess.toReversed()) {
        if (scenario === 'parallel-double-incomplete' && call === excess[0]) continue
        if (scenario === 'parallel-double-unrelated' && call === excess[1]) {
          complete({ ...call, toolCallId:'unknown' }, 'forged text')
          continue
        }
        complete(call,readFileSync(call.rawInput.Path,'utf8'))
      }
      finish('read-completed')
    } else if (id >= 100 && id < 130) {
      const option = result.outcome.optionId
      const current = calls[id - 100]
      writeFileSync(join(base, id === 100 ? 'permission.txt' : 'permission-'+(id-99)+'.txt'), option ?? 'cancelled', { flag: 'wx' })
      if (option === 'once') update({ sessionUpdate: 'tool_call_update', toolCallId: current.toolCallId, status: 'in_progress' })
      permits.set(current, option)
        if (projectBatch) {
          if (option === 'once') complete(current, readFileSync(current.rawInput.Path, 'utf8').split('\n')[1])
          else failed(current)
          if (permits.size === calls.length) finish('read-completed')
          continue
        }
      if (localReadPlan) {
        if (scenario === 'local-read-plan-early' && permits.size === calls.length) {
          assert.equal(option, 'reject')
          proposal(true, current)
          continue
        }
        if (current === tool && option === 'once' && scenario !== 'local-read-plan-no-data')
          complete(current, readFileSync(path, 'utf8').split('\n')[1])
        else if (current === calls[3] && scenario.endsWith('cancelled'))
          update({ sessionUpdate: 'tool_call_update', toolCallId: current.toolCallId, status: 'cancelled' })
        else if (current !== calls[3] || !scenario.endsWith('no-receipt'))
          failed(current, option === 'once' ? 'Native read unavailable: ' : undefined)
        if (permits.size === calls.length) {
          if (scenario === 'local-read-plan-direct') proposal()
          else send({ id: prompt, result: { stopReason: 'end_turn', usage: { totalTokens: 50, outputTokens: 6 } } })
        }
        continue
      }
      if (abortOnReject) {
        // AGY 1.6.4 stops outstanding siblings as soon as it sees reject_once.
        // A permitted read can finish independently before other decisions arrive.
        appendFileSync(join(base, 'batch-replies.jsonl'), JSON.stringify({ id, option }) + '\n')
        if (option === 'once' && !permits.has(calls[2])) {
          const { Path, StartLine } = current.rawInput
          complete(current, readFileSync(Path, 'utf8').split('\n')[StartLine - 1])
        } else failed(current)
        if (permits.size === calls.length) finish('denied')
        continue
      }
      if (scenario === 'denied-batch-late' && id === 100) {
        assert.equal(option, 'reject')
        const late = read('read-3', join(project, 'entry.txt'), 1, 1)
        calls.push(late)
        begin([late], 102)
        permission(101, { ...calls[1], status: 'pending' })
      }
      if (scenario === 'million' || scenario === 'budget') {
        assert.equal(option,'once')
        const { Path, StartLine, EndLine } = current.rawInput
        const lines = readFileSync(Path,'utf8').split('\n')
        const selected = lines.slice(StartLine-1,EndLine)
        const text = 'Showing lines '+StartLine+'-'+EndLine+' of '+lines.length+'\n'+selected.map((row,i)=>(i+StartLine)+': '+row).join('\n')
        complete(current,text)
        appendFileSync(join(base,'ranges.jsonl'), JSON.stringify({StartLine,EndLine,selected})+'\n')
        if (permits.size < calls.length) begin([calls[permits.size]],id+1)
        else finish('read-completed')
        continue
      }
      if (permits.size !== (scenario === 'mixed-python' ? 14 : calls.length)) continue
      if (sensitivePlan) {
        const refusal = scenario === 'sensitive-plan-no-reject' ? undefined : 'reject'
        const sibling = scenario === 'sensitive-plan-stale' ? 'reject' : refusal ? 'once' : undefined
        assert.deepEqual(calls.map(c => permits.get(c)), [...Array(21).fill('once'), refusal, sibling])
        for (const c of calls.slice(0,18))
          complete(c, scenario === 'sensitive-plan-forged' || scenario === 'sensitive-plan-one-forged' && c === tool
            ? 'unverified' : readFileSync(c.rawInput.Path,'utf8').split('\n')[1])
        for (const c of calls.slice(18,21)) failed(c)
        if (sibling === 'once') update({ sessionUpdate: 'tool_call_update', toolCallId: calls[22].toolCallId, status: 'cancelled' })
        else failed(calls[22])
        if (scenario === 'sensitive-plan-cancelled') update({ sessionUpdate: 'tool_call_update', toolCallId: calls[21].toolCallId, status: 'cancelled' })
        else if (scenario !== 'sensitive-plan-missing' && scenario !== 'sensitive-plan-late') failed(calls[21])
        if (scenario === 'sensitive-plan-direct') proposal()
        else send({ id: prompt, result: { stopReason: 'end_turn', usage: { totalTokens: 50, outputTokens: 6 } } })
        if (scenario === 'sensitive-plan-late') failed(calls[21])
        continue
      }
      if (scenario==='disconnect') process.exit(42)
      if (scenario==='cancel-approved' || scenario==='revoke-approved') {
        await new Promise(resolve => setTimeout(resolve,80))
      }
      // A replacement writer cannot change already-checked contents before the read completes.
      if (scenario === 'ok') assert.throws(() => closeSync(openSync(path, 'r+')), error => ['EBUSY', 'EPERM', 'EACCES'].includes(error.code))
      if (scenario === 'unfinished') finish('premature-report')
      else {
        // The second request can finish before the first in the same model step.
        for (const call of calls.toReversed()) {
          const { Path, StartLine, EndLine } = call.rawInput
          // A syntactically valid answer can straddle the last receipt.
          if (scenario === 'metering-batch-result-early' && call === calls[0])
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '{' } })
          if (scenario === 'mixed-python' && !permits.has(call)) {
            update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'cancelled',
              locations: location(Path), rawOutput: 'Aborted group: '+Path })
            continue
          }
          if (permits.get(call) !== 'once') {
            if (scenario === 'denied-completion') complete(call, 'forged text')
            else failed(call)
            continue
          }
          if (scenario === 'denied-batch-incomplete') continue
          const text = readFileSync(Path, 'utf8').split('\n').slice(StartLine - 1, EndLine).join('\n')
          if (Path === path && long) {
            assert.equal(text.length, 8594)
            assert.equal(text.split('\n').length, 105)
          }
          complete(call, scenario === 'truncated' ? text.slice(0, 3)
            : scenario === 'forged' || scenario === 'denied-batch-unverified' ? 'wrong text' : text)
        }
        if (doubleLimit) begin(excess,130)
        else if (noFinal) send({ id: prompt, result: { stopReason: 'end_turn' } })
        else finish(permits.get(tool) === 'once' ? 'read-completed' : 'denied')
      }
    } else if (method) send({ id, result: {} })
}
