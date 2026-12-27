/** Local ACP peer. The test marker is written only on receiving the one-shot grant. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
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
assert.deepEqual(JSON.parse(/^mcpServers: (.+)$/m.exec(profile)[1]), [{ name: 'agents_read' }])

const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const update = update => send({ method: 'session/update', params: { sessionId, update } })
const external = resolve(base, 'outside.txt')
const long = scenario === 'wide' || scenario.startsWith('parallel')
const doubleLimit = scenario.startsWith('parallel-double-')
const needsFinal = doubleLimit || scenario.startsWith('parallel-limit-')
const path = scenario === 'outside' ? external : join(project, long ? 'guide.txt' :
  ({ secret: 'notes.txt', hardlink: 'alias.txt', linked: 'linked/outside.txt' })[scenario] ?? 'entry.txt')
const location = path => [{ path: '/' + path.replaceAll('\\', '/') }]
function read(toolCallId, Path, StartLine, EndLine) {
  const rawInput = { Path, StartLine, EndLine }
  return { name: 'read_file', kind: 'read', toolCallId, title: 'Read ' + Path, rawInput, args: rawInput, locations: [{ path: Path }] }
}
const tool = read('read-1', path, long ? 1 : 2, long ? 200 : scenario === 'too-many-lines' ? 202 : 2)
const calls = [tool]
if (scenario.startsWith('parallel')) calls.push(read('read-2', join(project, 'entry.txt'), 2, 2))
const permits = new Map()
const excess = ['chapter-a.txt', 'chapter-b.txt'].map((name, i) => read('read-' + (3 + i), join(project, name), 1, 80))
const choices = [{ optionId: 'always', kind: 'allow_always' }, { optionId: 'reject', kind: 'reject_once' }]
if (scenario !== 'no-once') choices.push({ optionId: 'once', kind: 'allow_once' })
let child, prompt, rpc, cancelledBatch = false
function permission(id, toolCall) {
  send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options: choices } })
}
function lookup(id) {
  const call = { toolCallId: 'list-' + id, name: 'call_mcp_tool', kind: 'execute', status: 'pending',
    rawInput: { ServerName: 'agents_read', ToolName: 'project_list', Arguments: { path: '.' } } }
  update({ ...call, sessionUpdate: 'tool_call' })
  permission(id, call)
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
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params, result } = JSON.parse(line)
    if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
    else if (method === 'session/new') {
      assert.equal(params.cwd, process.cwd())
      assert.equal(params.mcpServers.length, 1)
      const server = params.mcpServers[0]
      assert.equal(server.name, 'agents_read')
      child = spawn(server.command, server.args, { stdio: 'pipe', windowsHide: true })
      const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
      rpc = async (id, method, params = {}) => {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
        return JSON.parse((await replies.next()).value).result
      }
      await rpc(1, 'initialize', { protocolVersion: '2025-06-18' })
      const tools = (await rpc(2, 'tools/list')).tools
      assert.deepEqual(tools.map(t => t.name).sort(), ['project_find', 'project_list', 'project_search'])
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
      if (prior !== undefined) {
        assert.ok(needsFinal)
        assert.notEqual(prompt, prior)
        assert.equal(params.prompt.length, 1)
        assert.equal(params.prompt[0].type, 'text')
        // Keep consuming input beyond the host's 600 ms grace period to detect late replies.
        if (doubleLimit) setTimeout(() => finish('finalized-from-accepted-evidence'), 850)
        else if (scenario === 'parallel-limit-empty') send({ id, result: { stopReason: 'end_turn' } })
        else if (scenario === 'parallel-limit-tool') {
          // An otherwise valid request in a text-only closing prompt cannot reopen project access.
          const next = read('read-3', path, 1, 1)
          update({ ...next, sessionUpdate: 'tool_call', status: 'in_progress' })
          send({ id: 102, method: 'session/request_permission', params: { sessionId, toolCall: next,
            options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }] } })
          finish('untrusted-followup')
        } else finish('finalized-from-accepted-evidence')
        continue
      }
      if (doubleLimit) lookup(200)
      else begin(calls, 100)
    } else if (id === 200 || id === 201) {
      assert.equal(result.outcome.optionId, 'once')
      const data = await rpc(id, 'tools/call', { name: 'project_list', arguments: { path: '.' } })
      assert.match(data.content[0].text, /guide\.txt/)
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'list-' + id, status: 'completed', rawOutput: data })
      if (id === 200) begin(calls, 100)
      else begin(excess, 130)
    } else if (id === 130 || id === 131) {
      const option = result.outcome.optionId
      appendFileSync(join(base, 'batch-replies.jsonl'), JSON.stringify({ id, option }) + '\n')
      assert.equal(option, 'reject')
      if (cancelledBatch) continue
      cancelledBatch = true
      // One reject_once cancels both requests. The second reply is never awaited by AGY.
      const refused = excess[id - 130], sibling = excess.find(call => call !== refused)
      if (scenario === 'parallel-double-unrelated') {
        // A failed sibling cannot attest to a refusal sent only for the cancelled call.
        failed(sibling)
        update({ sessionUpdate: 'tool_call_update', toolCallId: refused.toolCallId, status: 'cancelled',
          locations: location(refused.rawInput.Path) })
      } else {
        failed(refused)
        if (scenario === 'parallel-double-complete') failed(sibling)
      }
      send({ id: prompt, result: { stopReason: 'end_turn' } })
    } else if (id === 102) {
      writeFileSync(join(base, 'permission-3.txt'), result.outcome.optionId ?? 'cancelled', { flag: 'wx' })
    } else if (id === 100 || id === 101) {
      const option = result.outcome.optionId
      const current = calls[id - 100]
      writeFileSync(join(base, id === 100 ? 'permission.txt' : 'permission-2.txt'), option ?? 'cancelled', { flag: 'wx' })
      if (option === 'once') update({ sessionUpdate: 'tool_call_update', toolCallId: current.toolCallId, status: 'in_progress' })
      permits.set(current, option)
      if (permits.size !== calls.length) continue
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
          complete(call, text)
        }
        if (doubleLimit) lookup(201)
        else if (scenario === 'no-final' || needsFinal) send({ id: prompt, result: { stopReason: 'end_turn' } })
        else finish(permits.get(tool) === 'once' ? 'read-completed' : 'denied')
      }
    } else if (method) send({ id, result: {} })
  }
} finally {
  child?.stdin.end()
}
