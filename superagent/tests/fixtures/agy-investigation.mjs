/** Exercise the real managed relay with AGY 1.6.4's structured ACP wrapper. */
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
  assert.match(profile, /tools: \[read_file\]/)
  assert.match(profile, /mcpServers: \[\]/)
  assert.doesNotMatch(profile, /run_command|invoke_subagent|search_web/)
} else {
  assert.match(name, /^cluster-read-/)
  assert.match(profile, /tools: \[finish\]/)
  assert.match(profile, /mcpServers: \[agents_read\]/)
}
const send = value => process.stdout.write(JSON.stringify({ jsonrpc:'2.0', ...value }) + '\n')
const sessionId = 'agy-investigation'
const update = update => send({method:'session/update',params:{sessionId,update}})
let child, rpc, seq=0, prompt, tool
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params,result} = JSON.parse(line)
  if(method === 'initialize') send({id,result:{protocolVersion:1,agentCapabilities:{}}})
  else if(method === 'session/new') {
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
      assert.deepEqual((await rpc('tools/list')).tools.map(t=>t.name).sort(),['project_find','project_list','project_read','project_search'])
    }
    send({id,result:{sessionId,modes:{availableModes:[{id:'plan'}]}}})
  } else if(method==='session/set_mode') {
    assert.equal(params.modeId,'plan')
    send({id,result:{}})
  } else if(method==='session/prompt') {
    prompt=id
    if(worker) {
      update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'{"marker":"scoped-worker"}'}})
      send({id,result:{stopReason:'end_turn'}})
      continue
    }
    tool={toolCallId:'m1',name:'call_mcp_tool',kind:'execute',status:'pending',title:'MCP Tool project_read',
      rawInput:{ServerName:scenario==='foreign'?'other':'agents_read',ToolName:scenario==='write'?'write_file':'project_read',
        Arguments:{path:'entry.txt',start_line:2,lines:1}}}
    update({...tool,sessionUpdate:'tool_call'})
    send({id:100,method:'session/request_permission',params:{sessionId,toolCall:tool,options:[{optionId:'once',kind:'allow_once'}]}})
  } else if(id===100) {
    assert.equal(result.outcome.optionId,'once')
    assert.equal(scenario,'ok')
    const data=await rpc('tools/call',{name:tool.rawInput.ToolName,arguments:tool.rawInput.Arguments})
    assert.match(data.content[0].text,/TAIL-27/)
    update({sessionUpdate:'tool_call_update',toolCallId:tool.toolCallId,status:'completed',rawOutput:data})
    update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'{"marker":"TAIL-27"}'}})
    send({id:prompt,result:{stopReason:'end_turn'}})
  } else send({id,result:{}})
}
child?.stdin.end()
