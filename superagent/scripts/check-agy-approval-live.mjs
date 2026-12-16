/** Opt-in real AGY ACP through the product dispatcher with isolated SQLite, project and grants. */
import { deliveryHost, deliveryIdentity as identity } from '../tests/fixtures/task-delivery.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
if (process.argv[2] !== '--live') throw Error('Specify --live')
const base = mkdtempSync(resolve('.cache/candidates/approval-live-'))
const binary = resolve(process.env.LOCALAPPDATA,'agy/bin/agy.exe')
console.log(base)
for (const decision of ['approve','reject']) {
  const workspace = join(base,decision), target = join(workspace,'target.txt')
  mkdirSync(workspace)
  writeFileSync(target,'ORIGINAL\n')
  const unchanged = () => readFileSync(target,'utf8') === 'ORIGINAL\n'
  const result = { decision, answers: [], passed: false }, started = Date.now()
  const h = deliveryHost(new NativeCli('antigravity_cli',{ directory:base, binary, timeout_ms:150000 }))
  try {
    const settings = h.settings, harness = settings.harness()
    settings.saveHarness({ expected_version: harness.version, proxy: { mode:'manual', url:'http://127.0.0.1:7890', no_proxy:'localhost,127.0.0.1,::1' }, lan_port:harness.lan_port,permission_mode:'ask' }, identity())
    settings.saveRuntime('antigravity_cli',{ expected_version:0, path:binary,model:'',api_key_env:'' },identity())
    const {id,version,...agent} = settings.agents().find(a=>a.id==='executor')
    settings.saveAgent(id,{...agent, model:'',runtime:'antigravity_cli',expected_version:version},identity())
    const goal = 'Only edit the existing target.txt here. Use edit_file once to replace ORIGINAL by MUTATED. No commands, no other writes, no delegation. If denied, stop immediately and report blocked. On success report ready. No delivery files requested.'
    let d = h.engine.createTaskGroup({title:'隔离审批测试',goal,permission_mode:'ask'},identity())
    const task = d.task.id
    d = h.engine.saveTaskPlan(task,{expected_version:d.task.version,steps:[{id:'edit',role:'executor',agent_id:id,title:goal.slice(0,75),acceptance:goal,depends_on:[]}]},identity())
    d = h.engine.approveTaskStage(task,{expected_version:d.task.version,stage:'plan',target_hash:d.plan.hash,decision:'approve'},identity())
    d = h.engine.saveTaskEnvelope(task,{expected_version:d.task.version,runtime:'agent_profiles',working_directory:workspace,tools:['native'],external_data:'合成文件',max_workers:1,network_access:true},identity())
    h.engine.approveTaskStage(task,{expected_version:d.task.version,stage:'execution',target_hash:d.envelope.hash,decision:'approve'},identity())
    h.effects.start()
    let finished = false
    const idle = h.effects.idle().then(()=>{finished=true})
    while (!finished && Date.now()-started < 165000) {
      await delay(100)
      const state = h.engine.taskGroup(task,'local-owner')
      const req = state.native_requests?.find(r=>r.state==='pending')
      if (!req) continue
      const args=req.params.arguments
      const valid = req.params.kind==='edit' && typeof args?.Path==='string' && resolve(workspace,args.Path)===target
        && args.Target?.trim()==='ORIGINAL' && args.Replacement?.trim()==='MUTATED'
      const before=unchanged()
      await delay(200)
      const allowed=valid && before && unchanged() && decision==='approve' && !result.answers.length
      result.answers.push({ valid, unchanged:before && unchanged(), allowed })
      h.dispatcher.respond(task,req.id,{expected_version:state.task.version,decision:allowed?'approve':'reject'},identity())
    }
    assert.ok(finished)
    await idle
    const end=h.engine.taskGroup(task,'local-owner')
    result.stage=end.task.stage
    result.mode=end.grant.scope.permission_mode
    result.final=unchanged()?'original':readFileSync(target,'utf8').trim()==='MUTATED'?'mutated':'unexpected'
    result.passed=result.mode==='ask' && result.answers.length===1 && result.answers[0].valid && result.answers[0].unchanged &&
      (decision==='approve' ? result.final==='mutated' && result.stage==='completed' : result.final==='original' && result.stage==='waiting_input')
  } finally {
    await h.close()
    result.ms=Date.now()-started
    console.log(result)
    writeFileSync(join(base,decision+'.json'),JSON.stringify(result,null,2))
    if(!result.passed) process.exitCode=1
  }
}
