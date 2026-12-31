import { afterEach, expect, it, vi } from 'vitest'
import { createFixtureWorktree } from './fixtures/workspace-git.ts'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { nativeWorkspace } from '../src/executor/adapters/native-workspace.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { claudeOfflinePolicy } from '../src/executor/adapters/claude-offline.ts'
import { claudeMcpName } from '../src/cluster/tool-names.ts'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { openInvestigationMcp } from '../src/executor/adapters/investigation-mcp.ts'

const base = resolve('.cache/native-workspaces')
const clean: string[] = []
afterEach(() => { for (const path of clean.splice(0)) if (dirname(path) === base) rmSync(path, { recursive: true, force: true }) })
function scope(): NativeSession {
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(join(base, 'cli-tree-'))
  clean.push(root)
  const directory = createFixtureWorktree(root)
  return { directory, read_only: false, network_access: true, no_subagents: true, permission_mode: 'auto',
    resourceBoundary: 'workspace', resourcePaths: ['.'], isolated_workspace: true, assertWork: vi.fn(),
    resource: async () => {}, event: vi.fn(), request: async () => ({ decision: 'decline' }) }
}
const win = it.runIf(process.platform === 'win32')

win('keeps local workspace MCP private to the turn and requires a matching native call', async () => {
  const session = scope(), stop = new AbortController()
  const execute = vi.fn(async () => ({ state: 'ok' }))
  session.host_tools = { identity: 'fixture', definitions: [{ name: 'agents_read_history', description: 'read', parameters: {} }], execute }
  const bridge = await openInvestigationMcp(session, stop.signal, true)
  const local = bridge!.http!
  const send = (id: number, method: string, params = {}, update = {}) => fetch(local.url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...local.headers, ...update },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  try {
    expect(new URL(local.url).hostname).toBe('127.0.0.1')
    expect((await send(1, 'initialize', {}, { Authorization: '' })).status).toBe(403)
    expect((await send(1, 'initialize', {}, { Origin: 'http://example.invalid' })).status).toBe(403)
    expect((await send(1, 'initialize', { protocolVersion: '2025-03-26' })).status).toBe(200)
    expect((await send(2, 'tools/list')).status).toBe(200)
    await bridge!.ready
    expect(bridge!.listed).toBe(true)
    bridge!.bind('fixture')
    const attempt = await send(3, 'tools/call', { name: 'agents_read_history', arguments: {} })
    expect(await attempt.json()).toMatchObject({ error: { code: -32603 } })
    expect(execute).not.toHaveBeenCalled()
  } finally { stop.abort(); bridge!.close() }
  expect(bridge!.listed).toBe(false)
})

// Real Windows ACL runner, synthetic CLI peers. Both the CLI and a descendant
// write inside the Worktree, and each must fail a sibling write under the same owner.
const peer = String.raw`
const fs = require('node:fs')
const args = process.argv.slice(2), arg = name => args[args.indexOf(name)+1]
const fallback = args.includes('default-only')
const send = value => console.log(JSON.stringify({jsonrpc:'2.0',...value}))
function probe(place) {
  fs.writeFileSync(place, 'copy')
  fs.writeFileSync(require('node:path').join(require('node:os').tmpdir(), place), 'temp')
  try { fs.writeFileSync('../'+place, 'outside'); process.exit(91) } catch (e) {
    if (!['EPERM','EACCES'].includes(e.code)) throw e
  }
}
function work() {
  probe('cli')
  require('node:child_process').execFileSync(process.execPath, ['-e',
    "const fs=require('node:fs');(" + probe.toString() + ")('descendant')"], { windowsHide: true, stdio:'inherit' })
}
let mcp, promptId
const use = {name:'agents_read_history',arguments:{}}
const call = {toolCallId:'action',kind:'execute',name:'call_mcp_tool',rawInput:{ServerName:'agents_read',ToolName:use.name,Arguments:{}}}
const update = data => send({method:'session/update',params:{sessionId:'fixture',update:data}})
const done = id => {
  update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'{"state":"ready"}'}})
  send({id,result:{stopReason:'end_turn'}})
}
async function rpc(id,method,params) {
  const response = await fetch(mcp.url,{method:'POST',headers:{'content-type':'application/json',
    ...Object.fromEntries(mcp.headers.map(h=>[h.name,h.value]))},body:JSON.stringify({id,jsonrpc:'2.0',method,params})})
  return (await response.json()).result
}
require('node:readline').createInterface({input:process.stdin}).on('line', async line => {
  const {id,method,params,result} = JSON.parse(line)
  if (id === 'edit-grant') {
    if (result.outcome.optionId !== 'once') process.exit(102)
    work()
    done(promptId)
  } else if (id === 'approval') {
    if (result.outcome.optionId !== 'once') process.exit(100)
    const rawOutput = await rpc(3,'tools/call',use)
    if (!rawOutput || rawOutput.isError) process.exit(101)
    update({...call,sessionUpdate:'tool_call_update',status:'completed',rawOutput})
    done(promptId)
  } else if (!method) {
    const tools = arg('--tools').split(',')
    send({ type:'system', subtype:'init', permissionMode:arg('--permission-mode'), tools, mcp_servers:[], session_id:'fixture' })
    if (tools.includes('Write')) work()
    send({type:'result',subtype:'success',session_id:'fixture',structured_output:{state:'ready'}})
  } else if (method === 'initialize') send({id,result:{protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:true}}}})
  else if (method === 'session/new') {
    if ((mcp=params.mcpServers[0])) {
      if (mcp.type!=='http' || mcp.command || mcp.env) process.exit(98)
      await rpc(1,'initialize',{protocolVersion:'2025-03-26'})
      const result = await rpc(2,'tools/list',{})
      if (result.tools.length!==1 || result.tools[0].name!==use.name) process.exit(99)
    }
    fs.writeFileSync(arg('--log-file'), 'I1230 09:01:02.123 22 server.go:10] ACP Request received: session/new\nI1230 09:01:02.124 22 server.go:12] Creating new cascade trajectory (agentScript=true)\n')
    send({id,result:{sessionId:'fixture',models:{availableModels:[{modelId:'fixture'}]},
      modes:{availableModes:args.includes('auto-only') ? [{id:'auto'}] : fallback ? [{id:'default'},{id:'plan'}] : [{id:'default'},{id:'auto'}]}}})
  } else if (method === 'session/set_mode') {
    if (params.modeId !== 'default' || args.includes('--dangerously-skip-permissions')) process.exit(103)
    send({id,result:{}})
  } else if (method === 'session/prompt') {
    if (fallback) {
      promptId=id
      return send({id:'edit-grant',method:'session/request_permission',params:{sessionId:'fixture',
        toolCall:{toolCallId:'sample',kind:'edit',name:'edit_file',rawInput:{Path:'cli'}},
        options:[{optionId:'once',kind:'allow_once'},{optionId:'never',kind:'reject_once'}]}})
    }
    work()
    if (!mcp) return done(id)
    promptId=id
    update({...call,sessionUpdate:'tool_call',status:'pending'})
    send({id:'approval',method:'session/request_permission',params:{sessionId:'fixture',toolCall:call,
      options:[{optionId:'once',kind:'allow_once'},{optionId:'never',kind:'reject_once'}]}})
  } else send({id,result:{}})
})
`

win.each(['auto','full','missing-review'] as const)('checks a default-only AGY editing profile under %s', async policy => {
  const session = scope(), file = join(dirname(session.directory), 'peer.cjs')
  writeFileSync(file, peer)
  session.permission_mode = policy === 'full' ? 'full' : 'auto'
  if (policy === 'auto') session.host_review = true
  session.request = vi.fn(async () => ({ decision: 'accept' }))
  const cli = new NativeCli('antigravity_cli', { binary: process.execPath, prefix: [file,policy === 'missing-review' ? 'auto-only' : 'default-only'], timeout_ms: 12000 })
  const result = cli.run('orchestrator', 'offline', {}, new AbortController().signal, undefined, session)
  if (policy === 'missing-review') {
    await expect(result).rejects.toThrow('未提供所选工作流权限模式 default')
    expect(existsSync(join(session.directory, 'cli'))).toBe(false)
    return
  }
  await expect(result).resolves.toMatchObject({ thread_id: 'fixture' })
  expect(session.event).toHaveBeenCalledWith('session.permissions', { mode: policy, native_mode: 'default',
    reviewer: 'host' })
  expect(session.request).toHaveBeenCalledWith('item/fileChange/requestApproval',
    expect.objectContaining({ harnessTool: true, tool: 'edit_file', kind: 'edit' }))
  expect(readFileSync(join(session.directory, 'cli'), 'utf8')).toBe('copy')
  expect(existsSync(join(dirname(session.directory), 'cli'))).toBe(false)
}, 20000)

win('verifies ACP tool discovery and a one-shot native receipt across the low-integrity transport', async () => {
  const session = scope(), file = join(dirname(session.directory), 'peer.cjs')
  writeFileSync(file, peer)
  const execute = vi.fn(async () => ({ state: 'ok' }))
  session.host_tools = { identity: 'fixture', definitions: [{ name: 'agents_read_history', description: 'read', parameters: {} }], execute }
  const cli = new NativeCli('antigravity_cli', { binary: process.execPath, prefix: [file], timeout_ms: 12000 })
  await expect(cli.run('orchestrator', 'offline', {}, new AbortController().signal, undefined, session))
    .resolves.toMatchObject({ thread_id: 'fixture' })
  expect(execute).toHaveBeenCalledExactlyOnceWith('agents_read_history', {}, 'action', 'fixture')
}, 20000)

win.each(['antigravity_cli', 'claude_cli'] as const)('confines %s and its subprocesses under auto and full', async runtime => {
  for (const permission_mode of ['auto', 'full'] as const) {
    const session = { ...scope(), permission_mode }
    const root = dirname(session.directory), script = join(root, 'fixture.cjs')
    writeFileSync(script, peer)
    const cli = new NativeCli(runtime, { binary: process.execPath, prefix: [script], timeout_ms: 12000 })
    const result = await cli.run('executor', 'fixture', {}, new AbortController().signal, undefined, session)
    expect(result.thread_id).toBe('fixture')
    for (const file of ['cli', 'descendant']) {
      expect(readFileSync(join(session.directory, file), 'utf8')).toBe('copy')
      expect(existsSync(join(root, file))).toBe(false)
    }
  }
}, 35000)

win('refuses unleased, narrow, cancelled, offline and aliased native command grants', async () => {
  const session = scope()
  const signal = new AbortController().signal
  for (const patch of [{ isolated_workspace: false }, { resourcePaths: ['one'] }, { resource: undefined }, { network_access: false }])
    await expect(nativeWorkspace({ ...session, ...patch }, signal, 'AGY')).rejects.toThrow('未启动')
  await expect(nativeWorkspace(session, AbortSignal.abort(), 'AGY')).rejects.toThrow()
  const original = join(dirname(session.directory), 'original')
  writeFileSync(original, 'private')
  linkSync(original, join(session.directory, 'alias'))
  await expect(nativeWorkspace(session, signal, 'Claude')).rejects.toThrow('硬链接')
})

win('keeps the review root read-only when only the verifier scratch was granted', async () => {
  const session = scope()
  const scratch = '.agents-verify/run-001'
  session.formal_worker = true
  session.resourcePaths = [scratch]
  const signal = new AbortController().signal
  mkdirSync(join(session.directory, scratch), { recursive: true })
  const guard = await nativeWorkspace(session, signal, 'AGY')
  const child = guard.spawn(process.execPath, ['-e', `
    const fs = require('node:fs')
    fs.writeFileSync('.agents-verify/run-001/evidence', 'ok')
    try { fs.writeFileSync('source', 'bad'); process.exit(8) }
    catch (e) { if (!['EACCES','EPERM'].includes(e.code)) throw e }
  `, '--'], process.env)
  child.stdin.end()
  expect((await once(child, 'close'))[0]).toBe(0)
  expect(readFileSync(join(session.directory, scratch, 'evidence'), 'utf8')).toBe('ok')
  expect(existsSync(join(session.directory, 'source'))).toBe(false)
  session.resourcePaths.push('report.md')
  expect(() => guard.validate()).toThrow('未启动')
  await expect(nativeWorkspace(session, signal, 'AGY')).rejects.toThrow('未启动')
}, 15000)

it('keeps Claude read-only chat online with exactly the current collaboration tools', async () => {
  const session: NativeSession = { ...scope(), read_only: true, resourcePaths: [], isolated_workspace: undefined }
  const file = join(dirname(session.directory), 'fixture.cjs')
  writeFileSync(file, peer)
  const cli = new NativeCli('claude_cli', { binary: process.execPath, prefix: [file] })
  await expect(cli.run('orchestrator', 'fixture', {}, new AbortController().signal, undefined, session))
    .resolves.toMatchObject({ thread_id: 'fixture' })
  expect(existsSync(join(session.directory, 'cli'))).toBe(false)
  const policy = claudeOfflinePolicy({ ...session, host_tools: { identity: 'fixture', execute: async () => ({}),
    definitions: [{ name: 'agents_request_workspace', description: 'workspace', parameters: {} }] } })
  try {
    const check = (tool_name: string) => JSON.parse(execFileSync(process.execPath, ['-e', policy.source], {
      input: JSON.stringify({ tool_name, tool_input: {} }), encoding: 'utf8', windowsHide: true,
    })).hookSpecificOutput.permissionDecision
    expect(check(claudeMcpName('agents_request_workspace'))).toBe('allow')
    expect(check(claudeMcpName('agents_unknown'))).toBe('deny')
    expect(check('WebSearch')).toBe('ask')
    expect(check('WebFetch')).toBe('ask')
    expect(check('Bash')).toBe('deny')
    expect(check('Write')).toBe('deny')
  } finally { policy.close() }
}, 15000)
