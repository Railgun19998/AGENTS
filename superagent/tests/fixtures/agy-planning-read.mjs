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
assert.match(agent, /^cluster-read-/)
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
assert.match(profile, /^tools: \[read_file\]$/m)
assert.match(profile, /^commandExecutionPolicy: off$/m)
assert.deepEqual(JSON.parse(/^mcpServers: (.+)$/m.exec(profile)[1]), [])
assert.doesNotMatch(profile, /project_(?:list|find|search|read)|24000 字符|至多 200 行/)

const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const update = update => send({ method: 'session/update', params: { sessionId, update } })
const external = resolve(base, 'outside.txt')
const long = scenario === 'wide' || scenario.startsWith('parallel')
const doubleLimit = scenario.startsWith('parallel-double-')
const noFinal = scenario === 'no-final' || scenario.startsWith('parallel-limit-')
const path = scenario === 'outside' ? external : join(project, long ? 'guide.txt' :
  ({ secret: 'notes.txt', 'failed-location': 'notes.txt', 'denied-completion': 'notes.txt',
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
if (scenario.startsWith('parallel')) calls.push(read('read-2', join(project, 'entry.txt'), 2, 2))
if (scenario === 'million') {
  calls.length = 0
  for (let i=0; i<15; i++) calls.push(read('read-' + (i+1), path, i*300+1, (i+1)*300))
  calls.push(read('read-16',path,301,600))
}
if (scenario === 'budget') for (let i=2;i<=9;i++) calls.push(read('read-'+i,path,2,2))
if (scenario === 'bad-args') tool.rawInput.StartLine = 1.5
const permits = new Map()
const excess = ['chapter-a.txt', 'chapter-b.txt'].map((name, i) => read('read-' + (3 + i), join(project, name), 1, 80))
const choices = [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'reject', kind: 'reject_once' }]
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
  for (const [i, call] of group.entries()) {
    if (scenario === 'no-permission') {
      complete(call, 'forged text')
      finish('read-completed')
      continue
    }
    const toolCall = { ...call, status: 'pending' }
    if (scenario === 'changed-input') toolCall.rawInput = { ...call.rawInput, Path: external }
    if (scenario === 'changed-location') toolCall.locations = [{ path: external }]
    permission(offset + i, toolCall)
  }
}
function failed(call) {
  const text = 'Permission denied: ' + call.rawInput.Path
  update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'failed',
    locations: location(scenario === 'failed-location' ? external : call.rawInput.Path),
    rawOutput: text, content: [{ type: 'content', content: { type: 'text', text } }] })
}
function finish(marker) {
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ marker }) } })
  send({ id: prompt, result: { stopReason: 'end_turn' } })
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
      assert.equal(prior, undefined, 'host unexpectedly sent a second prompt')
      if (scenario === 'unexpected-command-approval') permission(99, { ...unexpected, status: 'pending' })
      else if (scenario === 'unexpected-command-receipt')
        update({ ...unexpected, sessionUpdate: 'tool_call', status: 'in_progress' })
      else if (scenario === 'million' || scenario === 'budget') begin(calls.slice(0,1),100)
      else begin(calls, 100)
    } else if (id === 99) {
      const option = result.outcome.optionId
      writeFileSync(join(base, 'permission.txt'), option ?? 'cancelled', { flag: 'wx' })
      assert.equal(option, 'reject')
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
      if (permits.size !== calls.length) continue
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
          if (permits.get(call) !== 'once') {
            if (scenario === 'denied-completion') complete(call, 'forged text')
            else failed(call)
            continue
          }
          const text = readFileSync(Path, 'utf8').split('\n').slice(StartLine - 1, EndLine).join('\n')
          if (Path === path && long) {
            assert.equal(text.length, 8594)
            assert.equal(text.split('\n').length, 105)
          }
          complete(call, scenario === 'truncated' ? text.slice(0, 3) : scenario === 'forged' ? 'wrong text' : text)
        }
        if (doubleLimit) begin(excess,130)
        else if (noFinal) send({ id: prompt, result: { stopReason: 'end_turn' } })
        else finish(permits.get(tool) === 'once' ? 'read-completed' : 'denied')
      }
    } else if (method) send({ id, result: {} })
}
