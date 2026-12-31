/** Opt-in Windows CLI smoke test. Empty home, disabled traffic and synthetic loopback responses only.
 * node --experimental-transform-types tests/native-workspace-loopback.mjs [Conda base path] [--require-shell]
 * The optional strict gate requires a successful native Bash receipt and actual output file.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import assert from 'node:assert/strict'
import { runtimeEntry } from '../src/cluster/runtime-entry.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { nativeWorkspace } from '../src/executor/adapters/native-workspace.ts'
import { spawnEnvironment } from '../src/executor/adapters/environment-process.ts'
import { stopOwnedProcess } from '../src/executor/adapters/native-session.ts'
import { claudeMcpName } from '../src/cluster/tool-names.ts'
import { agyProfile, agyTools } from '../src/executor/adapters/agy-tool-policy.ts'
import { openInvestigationMcp, investigationServer } from '../src/executor/adapters/investigation-mcp.ts'
import { createInterface } from 'node:readline'

const file = fileURLToPath(import.meta.url)
const fixture = resolve(dirname(file), '..', '.cache', 'native-workspaces')
if (process.argv[2] !== '--blank') {
  mkdirSync(fixture, { recursive: true })
  const root = mkdtempSync(join(fixture, 'loopback-'))
  const binaries = { agy: runtimeEntry('antigravity_cli', 'agy.exe').path, claude: runtimeEntry('claude_cli').path }
  const directories = {}
  for (const name of ['home','appdata','local','temp','claude','run']) {
    mkdirSync(directories[name] = join(root, name))
  }
  const { SystemRoot, SystemDrive, ComSpec, PATH, ProgramFiles } = process.env
  const { home, appdata, local, temp, claude, run } = directories
  const blocked = 'http://127.0.0.1:1'
  const result = spawnSync(process.execPath, ['--experimental-transform-types', file, '--blank', JSON.stringify(binaries),
    ...process.argv.slice(2)], { cwd: run, windowsHide: true, encoding: 'utf8', timeout: 160000, env: {
      SystemRoot, SystemDrive, ComSpec, PATH, ProgramFiles, HOME: home, USERPROFILE: home, APPDATA: appdata,
      LOCALAPPDATA: local, TMP: temp, TEMP: temp, TMPDIR: temp, CLAUDE_CONFIG_DIR: claude,
      HTTP_PROXY: blocked, HTTPS_PROXY: blocked, ALL_PROXY: blocked, NO_PROXY: 'localhost,127.0.0.1,::1',
      DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', CONDA_OFFLINE: 'true',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', ENABLE_TOOL_SEARCH: 'false',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', NO_COLOR: '1' } })
  console.log(result.stdout || '')
  if (result.stderr) console.error(result.stderr.slice(-1000))
  if (result.status != null && dirname(realpathSync.native(root)) === realpathSync.native(fixture)) rmSync(root, { recursive: true, force: true })
  process.exit(result.status ?? 1)
}
const root = dirname(process.cwd())
assert.equal(dirname(root), fixture)
assert.equal(process.env.USERPROFILE, join(root, 'home'))
assert.equal(process.env.CLAUDE_CONFIG_DIR, join(root, 'claude'))
const binaries = JSON.parse(process.argv[3])
const prefix = process.argv.slice(4).find(value=>value!=='--require-shell')
const environment = prefix ? { kind:'conda', prefix, executable:join(prefix,'Scripts','conda.exe') } : { kind:'local' }
for (const [runtime, binary] of Object.entries(binaries)) {
  assert.ok(existsSync(binary))
  const version = spawnSync(binary, ['--version'], { windowsHide:true, encoding:'utf8',timeout:10000 })
  console.log(runtime, environment.kind, version.status, version.stdout?.match(/\d+\.\d+\.\d+/)?.[0])
}
function session(name, read_only) {
  const directory = join(root,name)
  mkdirSync(directory)
  writeFileSync(join(directory,'existing.txt'), 'sample')
  return { directory, environment, resourceBoundary:'workspace', resourcePaths:read_only ? [] : ['.'],
    read_only, network_access:true, isolated_workspace:!read_only, no_subagents:true, permission_mode:'auto',
    resource:async()=>{}, assertWork(){}, request:async()=>({decision:'decline'}), event(){} }
}
for (const read of [true,false]) {
  const s = session('agy-'+read, read)
  const profile = 'synthetic'+(read ? 'read' : 'copy')
  const pinned = join(root,profile)
  const profileDir = join(pinned,'.agents','agents')
  mkdirSync(profileDir, {recursive:true})
  const hostName = read ? 'agents_request_workspace' : 'agents_read_history'
  s.host_tools = {identity:'offline',definitions:[{name:hostName,description:'Verify MCP discovery only',
    parameters:{type:'object',properties:{},additionalProperties:false}}],execute:async()=>{throw Error('No actions in ACP handshake')}}
  const mcp = await openInvestigationMcp(s, new AbortController().signal, !read)
  const tools = agyTools(s,undefined,read)
  writeFileSync(join(profileDir, profile+'.md'), agyProfile(profile,tools,'Synthetic initialization only',[investigationServer]))
  const cwd = read ? pinned : s.directory
  const args = ['acp','--add-dir',pinned,'--agent',profile,'--sandbox']
  const child = read ? spawnEnvironment(binaries.agy, args, {cwd, windowsHide:true,stdio:['pipe','pipe','pipe'],env:process.env}, environment)
    : (await nativeWorkspace(s,new AbortController().signal,'AGY')).spawn(binaries.agy,args,process.env)
  let handshake=false,opened=false,error='',codeName,reason
  createInterface({input:child.stdout}).on('line',line=>{
    const message = JSON.parse(line)
    if (message.id === 1 && message.result?.protocolVersion === 1) {
      console.log('ACP MCP capabilities', message.result.agentCapabilities?.mcpCapabilities)
      handshake = true
      child.stdin.write(JSON.stringify({id:2,jsonrpc:'2.0',method:'session/new',params:{cwd,mcpServers:[
        {name:investigationServer,...mcp.http ? {...mcp.http, headers:Object.entries(mcp.http.headers).map(([name,value])=>({name,value}))} : {...mcp.config,env:[]}}]}})+'\n')
    } else if (message.id === 2) {
      opened = !!message.result?.sessionId
      codeName = message.error?.code
      reason = message.error?.message?.match(/permission denied|access is denied|not logged in|auth required|login|auth|database|unauthorized|network|session|refused/i)?.[0]
      setTimeout(()=>child.stdin.end(),1200)
    } else child.stdin.end()
  })
  child.stderr.on('data', chunk=>{error+=chunk})
  child.stdin.on('error',()=>{})
  const ended = once(child,'close')
  child.stdin.write(JSON.stringify({id:1,jsonrpc:'2.0',method:'initialize',params:{protocolVersion:1,clientCapabilities:{}}})+'\n')
  const timer = setTimeout(()=>void stopOwnedProcess(child),12000)
  const [code] = await ended
  clearTimeout(timer)
  console.log('AGY startup only', {read,code,handshake,opened,listed:mcp.listed,codeName,reason,
    agentScript:error.includes('Creating new cascade trajectory (agentScript=true)'),
    blockedCrashLog:/crashes.*access is denied/i.test(error), blockedDiscovery:/daemon.*access is denied/i.test(error)})
  mcp.close()
  assert.equal(handshake,true)
  assert.equal(code,0)
  if (!opened) { assert.equal(codeName,-32000); assert.match(reason,/auth|login/i) }
}

let calls, index, tools, receipts
const server = createServer(async (req,res)=>{
  if (req.method!=='POST' || req.url.split('?')[0]!=='/v1/messages') { res.end('{}'); return }
  let raw = ''
  for await (const part of req) raw+=part
  const body = JSON.parse(raw)
  tools ??= body.tools?.map(t=>t.name)
  for (const item of body.messages.at(-1).content ?? []) if(item.type==='tool_result')
    receipts.push([item.tool_use_id,!!item.is_error,item.is_error?String(item.content).replaceAll(root,'<blank>').slice(0,250):null])
  const action = calls[index++]
  const content = action ? { type:'tool_use',name:action[0],input:action[1],id:'tool_'+index } : {type:'text',text:'{"ok":true}'}
  const reason = action?'tool_use':'end_turn'
  const message = {id:'msg_'+index,type:'message',role:'assistant',model:body.model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:1,output_tokens:1}}
  if(!body.stream) {res.setHeader('content-type','application/json');res.end(JSON.stringify({...message,content:[content],stop_reason:reason}));return}
  res.writeHead(200,{'content-type':'text/event-stream'})
  const send = (type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n')
  send('message_start',{message})
  send('content_block_start',{index:0,content_block:action?{...content,input:{}}:{type:'text',text:''}})
  send('content_block_delta',{index:0,delta:action?{type:'input_json_delta',partial_json:JSON.stringify(content.input)}:{type:'text_delta',text:content.text}})
  send('content_block_stop',{index:0})
  send('message_delta',{delta:{stop_reason:reason,stop_sequence:null},usage:{output_tokens:1}})
  send('message_stop',{})
  res.end()
})
server.listen(0,'127.0.0.1')
await once(server,'listening')
process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:'+server.address().port
process.env.ANTHROPIC_API_KEY='synthetic-only'
const schema = { type:'object',properties:{ok:{type:'boolean'}},required:['ok'],additionalProperties:false }
try {
  for (const read of [true,false]) {
    const s = session('claude-'+read,read)
    const receipt = [], target = join(s.directory,'new.txt')
    s.request = async (_method, input) => ({ decision:!read && input.tool === 'Bash' &&
      input.arguments?.command === 'echo approved > fixture-command.txt' ? 'accept' : 'decline' })
    const host = read ? 'agents_request_workspace' : 'agents_read_history'
    s.host_tools = {identity:'test',definitions:[{name:host,description:'Test host tool',
      parameters:{type:'object',properties:{},additionalProperties:false}}], execute:async name=>{receipt.push(name);return {state:'accepted'}}}
    calls = [['Read',{file_path:join(s.directory,'existing.txt')}],[claudeMcpName(host),{}],
      ...read ? [] : [['Write',{file_path:target,content:'inside'}],['Bash',{command:'echo approved > fixture-command.txt'}]],
      ['StructuredOutput',{ok:true}]]
    index=0;tools=undefined;receipts=[]
    let ok=false,error
    try {
      const result = await new NativeCli('claude_cli',{binary:binaries.claude,timeout_ms:35000})
        .run('orchestrator','offline synthetic',schema,AbortSignal.timeout(42000),undefined,s)
      ok=!!result.output
    } catch(e) {error=e.message.slice(0,200)}
    const written = existsSync(target) && readFileSync(target,'utf8')==='inside'
    const command = existsSync(join(s.directory,'fixture-command.txt'))
    const shell = calls.findIndex(([name])=>name==='Bash')
    const fileReceipts = receipts.filter(([id])=>id!=='tool_'+(shell+1))
    console.log('Claude CLI file and collaboration results',JSON.stringify({read,ok,error,index,tools,fileReceipts,receipt,written}))
    assert.equal(ok,true)
    assert.deepEqual(receipt,[host])
    assert.equal(written,!read)
    assert.equal(receipts.length,calls.length)
    assert.ok(fileReceipts.every(([,error])=>!error))
    if (read) assert.equal(command,false)
    else {
      const [,failed,detail] = receipts[shell]
      console.log('Claude native Bash', { status:command&&!failed?'passed':'blocked',command,failed,detail })
      if (failed) assert.match(detail,/EPERM|denied|EACCES/i)
      assert.equal(command,!failed)
      if (process.argv.includes('--require-shell')) assert.equal(command,true,'Native Bash did not write the expected file')
    }
  }
} finally {server.closeAllConnections();server.close()}
