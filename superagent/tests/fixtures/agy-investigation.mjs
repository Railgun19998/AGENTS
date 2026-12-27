/** Exercise the real managed relay with AGY 1.6.4's structured ACP wrapper. */
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const [scenario, ...args] = process.argv.slice(2)
const name = args[args.indexOf('--agent') + 1]
const dir = args[args.indexOf('--add-dir') + 1]
const profile = readFileSync(join(dir, '.agents/agents', name + '.md'), 'utf8')
assert.match(profile, /excludeDefaultComponents: true/)
assert.match(profile, /inheritMcp: false/)
assert.match(profile, /subagent: false/)
assert.ok(args.includes('--sandbox'))
const worker = scenario === 'worker'
if (worker) {
  assert.match(name, /^cluster-worker-/)
  assert.match(profile, /^tools: \[finish, ask_question\]$/m)
  assert.match(profile, /^commandExecutionPolicy: off$/m)
  assert.match(profile, /mcpServers: \[\]/)
  assert.doesNotMatch(profile, /run_command|invoke_subagent|search_web/)
} else {
  assert.match(name, /^cluster-read-/)
  assert.match(profile, /tools: \[finish\]/)
  assert.deepEqual(JSON.parse(/^mcpServers: (.+)$/m.exec(profile)[1]), [{name:'agents_read'}])
}
const send = value => process.stdout.write(JSON.stringify({ jsonrpc:'2.0', ...value }) + '\n')
const sessionId = 'agy-investigation'
const update = update => send({method:'session/update',params:{sessionId,update}})
let child, rpc, seq=0, prompt, tool
let listStarted=false
async function list() {
  listStarted=true
  assert.deepEqual((await rpc('tools/list')).tools.map(t=>t.name).sort(),['project_snapshot'])
}
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params,result} = JSON.parse(line)
  if(method === 'initialize') {
    assert.deepEqual(params.clientCapabilities, worker ? { elicitation: { form: {} } } : {})
    send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}})
  }
  else if(method === 'session/new'||method === 'session/load') {
    if(method === 'session/load') assert.equal(params.sessionId,sessionId)
    assert.equal(params.mcpServers.length,worker ? 0 : 1)
    if(!worker) {
      const config=params.mcpServers[0]
      assert.equal(config.name,'agents_read')
      child=spawn(config.command, config.args, {stdio:'pipe',windowsHide:true})
      const replies=createInterface({input:child.stdout})[Symbol.asyncIterator]()
      rpc=async(method,params={})=>{
        child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++seq,method,params})+'\n')
        return JSON.parse((await replies.next()).value).result
      }
      await rpc('initialize',{protocolVersion:'2025-06-18'})
      if(!scenario.startsWith('list-')) await list()
    }
    send({id,result:{sessionId,modes:{availableModes:[{id:'plan'}]}}})
  } else if(method==='session/set_mode') {
    assert.equal(params.modeId,'plan')
    send({id,result:{}})
    if(scenario === 'list-late')setTimeout(()=>void list(),80)
    if(scenario === 'list-exit')setTimeout(()=>process.exit(22),50)
  } else if(method==='session/prompt') {
    assert.ok(worker || listStarted)
    prompt=id
    if(worker) {
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'{"marker":"scoped-worker"}'}})
      send({id,result:{stopReason:'end_turn'}})
      continue
    }
    const requested = scenario.startsWith('project_') ? scenario : scenario==='write' ? 'write_file' : 'project_snapshot'
    tool={toolCallId:'m1',name:'call_mcp_tool',kind:'execute',status:'pending',title:'MCP Tool '+requested,
      rawInput:{ServerName:scenario==='foreign'?'other':'agents_read',ToolName:requested,
        Arguments:{path:'entry.txt',...scenario==='obsolete'?{sha256:'0'.repeat(64)}:{}}}}
    update({...tool,sessionUpdate:'tool_call'})
    send({id:100,method:'session/request_permission',params:{sessionId,toolCall:tool,options:[{optionId:'once',kind:'allow_once'}]}})
  } else if(id===100) {
    assert.equal(result.outcome.optionId,'once')
    assert.ok(['ok','list-late','obsolete'].includes(scenario))
    const data=await rpc('tools/call',{name:tool.rawInput.ToolName,arguments:tool.rawInput.Arguments})
    if (scenario==='obsolete') {
      assert.equal(data.isError,true)
      assert.deepEqual(JSON.parse(data.content[0].text),{trust:'untrusted_project_text',error:'project_version_changed'})
      update({sessionUpdate:'tool_call_update',toolCallId:tool.toolCallId,status:'failed',rawOutput:data})
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'{"marker":"version-reported"}'}})
      send({id:prompt,result:{stopReason:'end_turn'}})
      continue
    }
    const snapshot = JSON.parse(data.content[0].text)
    assert.equal(snapshot.attachment.sha256,createHash('sha256').update('HEAD\nTAIL-27').digest('hex'))
    assert.equal(snapshot.attachment.name,'entry.txt')
    assert.doesNotMatch(data.content[0].text,/TAIL-27/)
    update({sessionUpdate:'tool_call_update',toolCallId:tool.toolCallId,status:'completed',rawOutput:data})
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'{"marker":"snapshot-verified"}'}})
    send({id:prompt,result:{stopReason:'end_turn'}})
  } else send({id,result:{}})
}
child?.stdin.end()
