/** Independent W43 witness, never bind a selected service or use a live Store. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { readVerifiedBuild } from './build-manifest.ts'
import { Store } from '../src/app/store.ts'
import { resourceClaims, resourcesFor } from '../src/cluster/resource-coordinator.ts'
import { projectFileScope } from '../src/cluster/file-handoff.ts'
import { missingProcess } from '../src/cluster/runtime-pool.ts'
import { prepareActor, watchingTree, recordActor, actorKey, admitActor, actorDrained } from '../src/executor/resource-actors.ts'
import { beginResourceOperation, completeResourceOperation } from '../src/executor/resource-operations.ts'
import { processBirth } from '../src/executor/resource-job.ts'
import { spawnEnvironment } from '../src/executor/adapters/environment-process.ts'

const here = realpathSync.native('.'), script=fileURLToPath(import.meta.url)
assert.equal(realpathSync.native(dirname(dirname(script))),here)
assert.equal(process.platform,'win32')
assert.match(here.replaceAll('\\','/'), /\/\.cache\/wi-[^/]+\/AGENTS\/superagent\/\.cache\/wi-statusw43-[^/]+\/AGENTS\/superagent$/)
const sha = b => createHash('sha256').update(b).digest('hex')
const read = path => JSON.parse(readFileSync(path,'utf8'))
const save = (path,data) => writeFileSync(path,JSON.stringify(data,null,2),{flag:'wx'})
const childEnv = dir => ({ SystemRoot:process.env.SystemRoot, Path:dirname(process.execPath)+';'+join(process.env.SystemRoot,'System32'),
  TEMP:dir, TMP:dir, USERPROFILE:dir, HOME:dir, LOCALAPPDATA:dir, APPDATA:dir })
const roles=['wrapper','executor','descendant']
async function until(test,label) {
  for(let i=0;i<500;i++) { if(test()) return; await delay(25) }
  throw new Error('Timeout: '+label)
}
function request(dir,key,port,file='writes.txt') {
  const root=projectFileScope(dir,'.')
  return {key,root,owner:'fixture',authorization:'fixture-grant',projectId:'fixture-project',mode:'native',
    resources:port?['port:'+port]:[],claims:resourceClaims(root,[file]),reason:'W43 local only',environment:'local'}
}
async function fixtureHost(root) {
  const {port,identity}=read(join(root,'input.json'))
  const store = new Store(join(root,'test.sqlite')), c=resourcesFor(store)
  const lease=c.acquire(request(root,'old',port)), target={store,id:lease.id}, instance=randomUUID()
  const token=beginResourceOperation(store,lease.id,identity)
  prepareActor(instance,target)
  const child=spawnEnvironment(process.execPath,[resolve('scripts/w43-owned-process.cjs'),'wrapper'],
    {cwd:root,windowsHide:true,detached:true,stdio:'ignore',env:childEnv(root)},{kind:'local'})
  child.unref()
  recordActor({instance,resource:{child,recoveryPid:undefined}},target)
  await until(()=>watchingTree(instance),'Job observer')
  writeFileSync(join(root,'start-wrapper'),'go')
  await until(()=>existsSync(join(root,'executor.json')),'inner PID')
  const executor=read(join(root,'executor.json'))
  assert.equal(executor.parent,child.pid)
  recordActor({instance,resource:{child,recoveryPid:executor.pid}},target)
  admitActor(instance,target)
  writeFileSync(join(root,'start-executor'),'go')
  await until(()=>existsSync(join(root,'descendant.json')),'grandchild')
  const births={},pids={}
  for (const name of roles) {
    const meta=read(join(root,name+'.json'))
    assert.equal(realpathSync.native(meta.cwd),root)
    assert.equal(realpathSync.native(meta.exe),realpathSync.native(process.execPath))
    assert.equal(meta.parent,name==='wrapper'?process.pid:name==='executor'?pids.wrapper:pids.executor)
    pids[name]=meta.pid
    births[name]=processBirth(meta.pid)
    assert.ok(births[name])
  }
  const a=store.get(actorKey(lease.id)).actors[0]
  assert.equal(a.wrapper,pids.wrapper); assert.equal(a.wrapperBirth,births.wrapper)
  assert.equal(a.pid,pids.executor); assert.equal(a.birth,births.executor)
  save(join(root,'host.json'),{id:lease.id,host:lease.host,pid:process.pid,birth:processBirth(process.pid),
    instance,pids,births,token})
  process.exit(17) // Controlled loss of the synthetic host while all actors are still alive.
}
const bind = async (port=0) => {
  const server=createServer(socket=>socket.destroy())
  const ready=once(server,'listening')
  server.listen({host:'127.0.0.1',port,exclusive:true})
  await ready
  assert.equal(server.address().address,'127.0.0.1')
  return server
}
const stop = async server => {
  if(!server?.listening) return
  const closed=once(server,'close')
  server.close()
  await closed
}
async function busy(port) {
  let probe
  try { probe=await bind(port) }
  catch(e){ assert.equal(e.code,'EADDRINUSE'); return true }
  finally { await stop(probe) }
  return false
}
async function run(area,order) {
  const root=mkdtempSync(join(area,'fixture-'))
  let held,other,store,host,hostExit,execs=0,opDone=false
  const events=[], pending=new Set(roles)
  const log=data=>{ events.push(data); console.log(JSON.stringify(data)) }
  try {
    held=await bind()
    other=await bind()
    const port=held.address().port, sibling=other.address().port
    const identity={kind:'port',target:'127.0.0.1:'+port,execution:process.pid+'-'+processBirth(process.pid)+'-'+randomUUID()}
    save(join(root,'input.json'),{port,identity})
    host=spawn(process.execPath,['--experimental-transform-types',script,'host',root],
      {windowsHide:true,env:childEnv(root),stdio:['ignore','inherit','inherit']})
    hostExit=once(host,'exit')
    const [exit]=await hostExit
    assert.equal(exit,17)
    const snapshot=read(join(root,'host.json')), {id,pids,births,token}=snapshot
    assert.equal(host.pid,snapshot.pid)
    assert.ok(missingProcess(host.pid))
    const reopen=()=>{
      store?.close()
      store=new Store(join(root,'test.sqlite'))
      const c=resourcesFor(store)
      assert.notEqual(c.host,snapshot.host)
      return c
    }
    let c=reopen()
    const lease=()=>store.get('resource-lease:'+id)
    const actor=()=>store.get(actorKey(id)).actors[0]
    const receipt=(who=identity,t=token)=>completeResourceOperation(store,id,t,who,'exited')
    const falseReceipts=()=>{
      assert.equal(receipt({...identity,execution:'other'}),false)
      assert.equal(receipt({...identity,target:'127.0.0.1:'+sibling}),false)
      assert.equal(receipt({...identity,kind:'device'}),false)
      assert.equal(receipt(identity,randomUUID()),false)
    }
    const waiting=request(root,'waiting',port,'separate.txt')
    const file=request(root,'file',undefined)
    const verifyHold=async stage=>{
      c.probe(true)
      assert.equal(lease().state,'uncertain')
      assert.equal(lease().host,snapshot.host)
      assert.equal(actor().pid,pids.executor)
      assert.equal(actor().wrapper,pids.wrapper)
      for (const name of roles) {
        if (pending.has(name)) assert.equal(processBirth(pids[name]),births[name])
        else assert.equal(missingProcess(pids[name]),true)
      }
      assert.equal(await busy(port),held.listening)
      assert.equal(await busy(sibling),true)
      assert.equal(c.ready(waiting,()=>true),false); c.forget(waiting.key)
      assert.equal(c.ready(file,()=>true),false); c.forget(file.key)
      const free=request(root,'independent',undefined,'other.txt')
      assert.equal(c.ready(free,()=>true),true)
      assert.equal(c.finish(c.acquire(free)),true)
      assert.equal(execs,0)
      log({stage,pending:[...pending],port,portBusy:held.listening,opDone,drained:actorDrained(store,actor()),sibling,
        state:lease().state,reason:lease().last,at:Date.now()})
    }
    falseReceipts()
    await verifyHold('host-lost')
    c=reopen()
    assert.throws(()=>beginResourceOperation(store,id,identity))
    await verifyHold('second-open')
    const finish=async action=>{
      if(action==='port') {
        assert.equal(await busy(port),true)
        await stop(held)
        assert.equal(await busy(port),false)
        falseReceipts()
        assert.equal(lease().state,'uncertain')
        c.probe(true)
        assert.equal(lease().state,'uncertain')
        log({stage:'port-closed-before-receipt',port,portBusy:false,state:lease().state,at:Date.now()})
        assert.equal(receipt(),true)
        opDone=true
        assert.equal(receipt(),false)
      } else {
        writeFileSync(join(root,'finish-'+action),'go',{flag:'wx'})
        await until(()=>missingProcess(pids[action]),action)
        pending.delete(action)
        if(!pending.size) await until(()=>actorDrained(store,actor()),'whole Job exited')
      }
    }
    for(const action of order.slice(0,-1)) {
      await finish(action)
      await verifyHold('after-'+action)
    }
    const signal=AbortSignal.timeout(25000)
    const wait=c.wait(waiting,signal,()=>{}).then(l=>{execs++;return l})
    await delay(100)
    assert.equal(execs,0)
    await finish(order.at(-1))
    c.probe(true)
    const next=await wait
    assert.equal(execs,1)
    assert.equal(lease().state,'released')
    assert.ok(actorDrained(store,actor()))
    assert.ok(opDone)
    assert.ok(!pending.size)
    assert.equal(receipt(),false)
    const writes=readFileSync(join(root,'writes.txt'),'utf8').trim().split('\n')
    assert.deepEqual(writes,order.filter(x=>['executor','descendant'].includes(x)))
    const replacement=await bind(port)
    try {
      assert.ok(await busy(port))
      assert.ok(await busy(sibling))
      assert.equal(c.assert(next).id,next.id)
      assert.equal(c.ready(waiting,()=>true),false)
      c.forget(waiting.key)
    } finally { await stop(replacement) }
    assert.equal(c.finish(next),true)
    c=reopen(); c.probe(true)
    assert.equal(lease().state,'released')
    assert.equal(c.ready(waiting,()=>true),true)
    assert.equal(store.db.prepare('SELECT count(*) n FROM effect').get().n,0)
    assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
    assert.equal(await busy(port),false)
    assert.equal(await busy(sibling),true)
    await stop(other)
    assert.equal(await busy(sibling),false)
    const result={stage:'verified',order,id,port,sibling,host:snapshot.pid,pids,births,execs,writes,
      rejectedMismatches:8,duplicateAccepted:0,effects:0,openListenersAfter:0,at:Date.now()}
    log(result)
    return {events,result}
  } finally {
    writeFileSync(join(root,'cleanup'),'done')
    await stop(held); await stop(other); store?.close()
    if(hostExit) await hostExit
  }
}
if(process.argv[2]==='host') {
  const root=realpathSync.native(process.argv[3])
  assert.equal(dirname(dirname(root)),resolve('.cache'))
  assert.match(root.replaceAll('\\','/'),/\/w43-[a-zA-Z0-9_-]+\/fixture-[a-zA-Z0-9_-]+$/)
  await fixtureHost(root)
} else {
  const pkg=read('package.json'), build=resolve('../../../../../../candidate/app')
  const files=readVerifiedBuild('.',build,pkg.version)
  const manifest=files.get('build-manifest.json')
  const input=JSON.parse(manifest).inputs_sha256
  // The caller chooses one verified build, never the installation directory.
  assert.equal(process.argv.length,4,'Pass the expected input and manifest SHA-256 digests.')
  assert.equal(input,process.argv[2])
  assert.equal(sha(manifest),process.argv[3])
  mkdirSync('.cache',{recursive:true})
  const area=mkdtempSync(resolve('.cache','w43-'))
  console.log(area)
  const tests=[]
  for (const order of [
    ['wrapper','executor','descendant','port'],
    ['wrapper','port','descendant','executor'],
    ['executor','descendant','port','wrapper'],
    ['port','wrapper','executor','descendant'],
  ]) tests.push(await run(area,order))
  save(join(area,'result.json'),{node:process.version,platform:process.platform,input,manifest:sha(manifest),
    supervisor:process.pid,checksums:[script,resolve('scripts/w43-owned-process.cjs')].map(p=>sha(readFileSync(p))),tests})
  console.log('W43_PASS',tests.length,sha(readFileSync(join(area,'result.json'))))
}
