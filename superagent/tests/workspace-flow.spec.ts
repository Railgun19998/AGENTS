import { expect, it } from 'vitest'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { decideDelivery, deliveryIdentity, deliveryHost } from './fixtures/task-delivery.ts'
import { initializeFixtureGit } from './fixtures/workspace-git.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'
import { ResourceChannel } from '../src/cluster/resource-session.ts'
import { ToolResources } from '../src/executor/adapters/resource-tools.ts'

it('W04 W16 chat updates the original during a controlled worker edit and the verifier reads both changes', async ()=>{
  const file='shared.txt', initial='one\nline\ntwo\n', chat='one\nline\nchat\n', final='task\nline\nchat\n'
  const order:string[]=[]
  const h=deliveryHost({run:async(role,body,_schema,signal,_config,native)=>{
    const root=native!.directory, thread_id=crypto.randomUUID()
    native!.event('session.started',{thread_id})
    const report=(delivery:unknown)=>({thread_id,turn_id:crypto.randomUUID(),output:{state:'ready',summary:'同步内容',delivery}})
    if (role==='executor') {
      order.push(role)
      expect(readFileSync(join(root,file),'utf8')).toBe(initial)
      writeFileSync(join(root,file),'task\nline\ntwo\n')
      const channel=new ResourceChannel(h.store,{root:projectFileScope(h.directory,'.'),owner:'local-owner',
        projectId:'delivery-project',key:'real-chat-tool',authorization:'chat-input',conversationId:'chat',mode:'host',
        claims:[],resources:[],reason:'chat edit'},signal,()=>{})
      try {
        const tools=new ToolResources(h.directory)
        const session={directory:h.directory,resource:channel.handle,read_only:false,network_access:false,event(){},async request(){}}
        await tools.read(session,file,async()=>({isError:false}))
        await tools.mutate(session,'chat-change','write',{file_path:file,content:chat},()=>{})
        expect(readFileSync(join(h.directory,file),'utf8')).toBe(chat)
        order.push('chat')
      } finally { channel.close() }
      return report({files:[{path:file,name:file}],checks:[]})
    }
    order.push(role)
    const actual=readFileSync(join(root,file),'utf8'), [item]=JSON.parse(body).delivery_candidates
    expect(actual).toBe(final)
    expect(readFileSync(join(h.directory,file),'utf8')).toBe(chat)
    expect(item.sha256).toBe(createHash('sha256').update(actual).digest('hex'))
    return report({files:[],checks:[{artifact_id:item.id,sha256:item.sha256,status:'passed',method:'read',evidence:actual}],
      scenarios:[{item_id:'both',artifact_ids:[item.id],method:'read',status:'passed',environment:'real',
        cases:1,input:file,expected:final,actual,reproduce:'Read shared.txt',untested:'External apps'}]})
  }},undefined,true)
  try {
    writeFileSync(join(h.directory,file),initial)
    initializeFixtureGit(h.store, h.directory, 'delivery-project', 'local-owner', [file])
    const {task}=h.prepare([{id:'write',role:'executor',title:'改第一行',acceptance:'第一行改为 task',depends_on:[],output_files:[file],write_paths:[file]},
      {id:'review',role:'verifier',title:'复核',acceptance:'保留聊天更新',depends_on:['write'],
        acceptance_items:[{id:'both',outcome:'两处修改完整',required_environment:'real'}]}])
    h.effects.start()
    await h.effects.idle()
    expect(order,JSON.stringify(h.engine.taskGroup(task.id,'local-owner').integration)).toEqual(['executor','chat','verifier'])
    expect(readFileSync(join(h.directory,file),'utf8')).toBe(final)
    expect(decideDelivery(h,task.id).task.stage).toBe('completed')
  } finally {await h.close()}
}, 240_000)

// Controlled model turns, real worker filesystem, Node assertions, SQLite and host scheduling.
it('W18 W19 W47 isolates the failed revision and publishes only after host and independent checks', async () => {
  const threads = new Map<string, string>(), results: number[] = [], attempts = new Set<string>()
  const evidence = '输入 []，预期 0，实际 TypeError，复现 sum([])'
  const host = deliveryHost({ run: async (role, input, _, signal, config, session) => {
    const ctx = JSON.parse(input), root = session!.directory, file = join(root, 'sum.cjs')
    const thread_id = session!.resumed_thread ?? crypto.randomUUID()
    session!.event('session.started', { thread_id })
    const reply = (delivery: unknown) => ({ thread_id, turn_id: crypto.randomUUID(), output: { state: 'ready', summary: '已执行', delivery } })
    expect(root.toLowerCase()).not.toBe(host.directory.toLowerCase())
    expect(existsSync(join(host.directory,'sum.cjs'))).toBe(false)
    attempts.add(ctx.worker_authorization.assignment_id)
    if (threads.has(role)) {
      expect(session!.resumed_thread).toBeUndefined()
      expect(ctx.rework_feedback).toContain(evidence)
    }
    threads.set(role, thread_id)
    const run = (path: string) => spawnSync(process.execPath, [path], { cwd: root, windowsHide: true, encoding: 'utf8', signal })
    if (role === 'executor') {
      writeFileSync(file, 'module.exports = xs => xs.reduce((a,b)=>a+b' + (results.length ? ',0' : '') + ')')
      expect(run('existing.cjs').status).toBe(0)
      return reply({ files: [{ path: 'sum.cjs', name: 'sum.cjs' }], checks: [] })
    }
    const [candidate] = ctx.delivery_candidates
    const hash = () => createHash('sha256').update(readFileSync(file)).digest('hex')
    expect(hash()).toBe(candidate.sha256)
    const script = join(root, ctx.verify_scratch_dir, 'probe.cjs')
    writeFileSync(script, `
      const sum = require('../../sum.cjs'), assert = require('node:assert/strict')
      for (const [xs, expected] of [[[1,2],3], [[-1,1],0], [[],0]]) {
        console.log(JSON.stringify(xs))
        assert.equal(sum(xs), expected)
      }`)
    const probe = run(script)
    expect(probe.stdout.trim().split(/\r?\n/)).toEqual(['[1,2]', '[-1,1]', '[]'])
    if (probe.status) expect(probe.stderr).toContain('TypeError: Reduce of empty array')
    expect(hash()).toBe(candidate.sha256)
    results.push(probe.status!)
    const status = probe.status === 0 ? 'passed' : 'failed'
    return reply({ files: [], checks: [{ artifact_id: candidate.id, sha256: hash(), method: 'Node 3 cases',
      status, evidence: probe.status === 0 ? '3/3 passed' : evidence }],
      scenarios: [{ item_id: 'sum-boundary', artifact_ids: [candidate.id], method: 'Node assert.strictEqual', status,
        environment: 'real', cases: 3, input: probe.stdout.trim(), expected: '3, 0, 0', actual: probe.status ? evidence : '3, 0, 0',
        reproduce: '加载 sum.cjs 后运行 sum([])', untested: '非整数输入' }] })
  } }, undefined, true)
  try {
    writeFileSync(join(host.directory, 'existing.cjs'), "require('node:assert/strict').equal(require('./sum.cjs')([2,3]),5)")
    initializeFixtureGit(host.store, host.directory, 'delivery-project', 'local-owner', ['existing.cjs'])
    const start = host.prepare([
      { id: 'sum', title: '求和', role: 'executor', acceptance: 'sum.cjs 数组求和', depends_on: [], output_files: ['sum.cjs'], write_paths: ['sum.cjs'] },
      { id: 'verify', title: '验证求和', role: 'verifier', acceptance: '返回所有整数之和，空数组返回零', depends_on: ['sum'],
        acceptance_items: [{ id: 'sum-boundary', outcome: '数组、负数和空数组均正确', required_environment: 'real' }] },
    ])
    host.effects.start()
    await host.effects.idle()
    expect(results, JSON.stringify(host.engine.taskGroup(start.task.id, 'local-owner').task)).toEqual([1])
    host.engine.reworkSteps(start.task.id, ['sum', 'verify'].map(step_id => ({ step_id, instruction: evidence })), deliveryIdentity())
    await host.effects.idle()
    expect(results, JSON.stringify(host.engine.taskGroup(start.task.id, 'local-owner').task)).toEqual([1,0])
    expect(existsSync(join(host.directory,'sum.cjs')),JSON.stringify(host.store.keys('workspace-integration:').map(k=>host.store.get(k)))).toBe(true)
    const end = decideDelivery(host, start.task.id)
    expect(results, end.task.blocker).toEqual([1, 0])
    expect(attempts.size).toBe(4)
    expect(end.plan!.hash).toBe(start.plan!.hash)
    expect(end.delivery!.checks.map(c => c.status)).toEqual(['failed', 'passed'])
    expect(end.delivery!.scenarios!.map(c => c.status)).toEqual(['failed', 'passed'])
    const fixed = end.delivery!.artifacts.at(-1)!, reviewed = end.delivery!.checks.at(-1)!
    expect(fixed.revision).toBe(2)
    expect(fixed.agent_id).not.toBe(reviewed.agent_id)
    expect(reviewed).toMatchObject({ artifact_id: fixed.id, sha256: fixed.sha256 })
    expect(end.delivery!.manifest).toMatchObject({ scope: 'declared', check_ids: [reviewed.id], artifact_ids: [fixed.id],
      scenario_ids: [end.delivery!.scenarios!.at(-1)!.id] })
    expect(end.delivery!.manifest!.verification).toBe('reported')
    expect(end.task.stage).toBe('completed')
    expect(existsSync(join(host.directory, '.agents-verify'))).toBe(false)
  } finally { await host.close() }
}, 240_000)

it.each([true,false])('W18 W19 frozen client and server contract, repaired=%s',async repaired=>{
  let rounds=0, verifierRuns=0
  const host=deliveryHost({run:async(role,body,_,signal,config,session)=>{
    const ctx=JSON.parse(body), root=session!.directory, thread_id=crypto.randomUUID()
    session!.event('session.started',{thread_id})
    const reply=(delivery:unknown)=>({thread_id,turn_id:crypto.randomUUID(),output:{state:'ready',summary:'契约测试',delivery}})
    expect(existsSync(join(host.directory,'api.json'))).toBe(false)
    if(role!=='verifier') {
      rounds++
      writeFileSync(join(root,'api.json'),JSON.stringify({[repaired&&rounds>1?'name':'title']:'v'+rounds}))
      return reply({files:[{name:'api.json',path:'api.json'}],checks:[]})
    }
    verifierRuns++
    const [f]=ctx.delivery_candidates
    const actual=spawnSync(process.execPath,['client.cjs'],{cwd:root,signal,windowsHide:true,encoding:'utf8'})
    const status=actual.status===0?'passed':'failed'
    const evidence='输入 api.json，期望 name 存在，实际 '+actual.stdout.trim()
    return reply({files:[],checks:[{artifact_id:f.id,sha256:f.sha256,status,method:'client.cjs',evidence}],
      scenarios:[{item_id:'contract',artifact_ids:[f.id],method:'Node client',status,environment:'real',cases:1,
        input:'api.json',expected:'name 存在',actual:evidence,reproduce:'node client.cjs',untested:'外部接口'}]})
  }},undefined,true)
  try {
    writeFileSync(join(host.directory,'client.cjs'),"const data=require('./api.json');console.log(Object.keys(data));if(!data.name)process.exit(1)")
    initializeFixtureGit(host.store, host.directory, 'delivery-project', 'local-owner', ['client.cjs'])
    const initial=host.prepare([
      {id:'server',role:'executor',title:'后端',acceptance:'提供 name',depends_on:[],output_files:['api.json']},
      {id:'check',role:'verifier',title:'前端联调',acceptance:'确认 name',depends_on:['server'],
        acceptance_items:[{id:'contract',outcome:'name 必须存在',required_environment:'real'}]},
    ])
    const id=initial.task.id
    const retry=()=>host.engine.reworkSteps(id,[{step_id:'server',instruction:'按前端契约修复 name'},
      {step_id:'check',instruction:'重测客户端'}],deliveryIdentity())
    host.effects.start()
    await host.effects.idle()
    expect(host.engine.decisionOptions(id,initial.task.owner).preflight.deliver.available).toBe(false)
    expect(()=>decideDelivery(host,id)).toThrow()
    for(let i=0;i<(repaired?1:3);i++){
      retry()
      await host.effects.idle()
    }
    expect(verifierRuns).toBe(repaired?2:4)
    expect(rounds).toBe(verifierRuns)
    if(repaired){
      expect(JSON.parse(readFileSync(join(host.directory,'api.json'),'utf8'))).toEqual({name:'v2'})
      expect(decideDelivery(host,id).task.stage).toBe('completed')
    } else {
      expect(retry).toThrow(expect.objectContaining({code:'rework_limit'}))
      expect(existsSync(join(host.directory,'api.json'))).toBe(false)
      expect(host.store.cluster.deliveries.get(id)!.checks.filter(c=>c.status==='failed')).toHaveLength(4)
    }
  }finally{await host.close()}
}, 240_000)
