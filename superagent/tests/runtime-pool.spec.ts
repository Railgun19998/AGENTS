/** Real pipes and SQLite, synthetic CLI peers. No accounts, endpoints or production data. */
import { afterEach, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { Store } from '../src/app/store.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import { RuntimePool, enableRuntimePool, bindRuntime, finishRuntime, nativeOwnerKey, NativeExitUnconfirmed, useNativeRuntime } from '../src/cluster/runtime-pool.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { CodexReasoner, type LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'
import { ResidentCli } from '../src/executor/adapters/resident-cli.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { formattedRun } from '../src/executor/adapters/output-format.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { decideDelivery, deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'
import { readExecutionRecords } from '../src/cluster/execution-records.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { vi.useRealTimers(); for (const dispose of cleanup.splice(0)) await dispose() })

it('keeps active calls separate from idle LRU and defers invalidation until release', async () => {
  vi.useFakeTimers()
  const pool = new RuntimePool(1000, 1)
  const create = () => ({ close: vi.fn(async () => {}), healthy: () => true })
  const active = pool.acquire('busy', 'a', undefined, create)
  expect(() => pool.acquire('busy', 'b', undefined, create)).toThrow('活动轮次')
  const a = pool.acquire('a', 'a', undefined, create)
  await a.release('thread-a')
  const b = pool.acquire('b', 'b', undefined, create)
  await b.release('thread-b')
  expect(a.resource.close).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1001)
  expect(b.resource.close).toHaveBeenCalledOnce()
  pool.invalidate('busy')
  expect(active.resource.close).not.toHaveBeenCalled()
  await active.release('thread')
  expect(active.resource.close).toHaveBeenCalledOnce()
  expect(pool.counts).toEqual({ active: 0, idle: 0 })
  await pool.close()
})

it('only releases an exact, healthy idle instance and refuses stale or busy requests', async () => {
  const pool = new RuntimePool(60000, 2)
  cleanup.push(() => pool.close())
  const create = () => ({ healthy: vi.fn(() => true), close: vi.fn(async () => {}) })
  const lease = pool.acquire('worker', 'codex', undefined, create)
  expect(lease.observeExit('thread')).toBeUndefined()
  lease.confirm('thread')
  const { process_instance: id, resident } = lease.observeExit('thread')!
  expect(resident).toBe(false)
  expect(lease.observeExit('wrong')).toBeUndefined()
  expect(pool.instanceState('worker', 'thread', id)).toBe('active')
  expect(await pool.releaseResident('worker', 'thread', id)).toBe(false)
  await lease.release('thread')
  expect(lease.observeExit('thread')).toBeUndefined()
  expect(pool.instanceState('worker', 'thread', id)).toBe('resident')
  expect(await pool.releaseResident('wrong', 'thread', id)).toBe(false)
  expect(await pool.releaseResident('worker', 'wrong', id)).toBe(false)
  expect(await pool.releaseResident('worker', 'thread', 'wrong')).toBe(false)
  await pool.turn('worker', 'answer', new AbortController().signal, async () => {
    expect(await pool.releaseResident('worker', 'thread', id)).toBe(false)
    const next = pool.acquire('worker', 'codex', 'thread', create)
    expect(next.observeExit('thread')).toEqual({ process_instance: id, resident: true })
    expect(await pool.releaseResident('worker', 'thread', id)).toBe(false)
    await next.release('thread')
  })
  lease.resource.healthy.mockReturnValue(false)
  expect(pool.instanceState('worker', 'thread', id)).toBe('unknown')
  expect(await pool.releaseResident('worker', 'thread', id)).toBe(false)
  expect(lease.resource.close).not.toHaveBeenCalled()
  lease.resource.healthy.mockReturnValue(true)
  const closing = pool.releaseResident('worker', 'thread', id)
  expect(pool.instanceState('worker', 'thread', id)).toBe('unknown')
  expect(await pool.releaseResident('worker', 'thread', id)).toBe(false)
  expect(await closing).toBe(true)
  expect(lease.resource.close).toHaveBeenCalledOnce()
  const replaced = pool.acquire('worker', 'codex', 'thread', create)
  const replacement = replaced.observeExit('thread')!
  expect(replacement.process_instance).not.toBe(id)
  expect(replacement.resident).toBe(false)
  await replaced.release('thread')
  expect(await pool.releaseResident('worker', 'thread', id)).toBe(false)
  expect(replaced.resource.close).not.toHaveBeenCalled()
  expect(pool.instanceState('worker', 'thread', replacement.process_instance)).toBe('resident')
})

it('shares only equivalent HTTP dispatchers, drains settings changes and closes idle transports', async () => {
  vi.useFakeTimers()
  const pool = new RuntimePool(1000, 2)
  const create = () => ({ close: vi.fn(async () => {}) })
  const a = pool.transport(['local', 'direct', 'one'], create)
  const b = pool.transport(['local', 'direct', 'one'], create)
  const c = pool.transport(['local', 'direct', 'two'], create)
  expect(a.value).toBe(b.value)
  expect(c.value).not.toBe(a.value)
  a.release(); c.release()
  await vi.advanceTimersByTimeAsync(1001)
  expect(a.value.close).not.toHaveBeenCalled()
  expect(c.value.close).toHaveBeenCalledOnce()
  b.release()
  pool.invalidate()
  expect(a.value.close).toHaveBeenCalledOnce()
  await pool.close()
})

it('reconfigures from the original idle timestamps, evicts the oldest and does not interrupt active work', async () => {
  vi.useFakeTimers()
  const pool = new RuntimePool(60000, 4)
  const create = () => ({ close: vi.fn(async () => {}), healthy: () => true })
  const busy = pool.acquire('running', 'active', undefined, create)
  const transport = pool.transport('busy', create), idleTransport = pool.transport('idle', create)
  idleTransport.release()
  const first = pool.acquire('first', 'host', undefined, create)
  await first.release('one')
  await vi.advanceTimersByTimeAsync(2000)
  const next = pool.acquire('next', 'host', undefined, create)
  await next.release('two')
  await vi.advanceTimersByTimeAsync(3000)
  pool.configure({ idle_seconds: 6, idle_limit: 1 })
  expect(first.resource.close).toHaveBeenCalledOnce()
  expect(pool.resident('next', 'two')).toBe(true)
  expect(pool.resident('other', 'two')).toBe(false)
  expect(pool.resident('next', 'one')).toBe(false)
  await vi.advanceTimersByTimeAsync(1000)
  expect(idleTransport.value.close).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1999)
  expect(pool.counts).toEqual({ idle: 1, active: 1 })
  await vi.advanceTimersByTimeAsync(1)
  expect(next.resource.close).toHaveBeenCalledOnce()
  pool.configure({ idle_seconds: 0, idle_limit: 4 })
  expect(busy.resource.close).not.toHaveBeenCalled()
  expect(transport.value.close).not.toHaveBeenCalled()
  await busy.release('live')
  transport.release()
  expect(transport.value.close).toHaveBeenCalledOnce()
  expect(busy.resource.close).toHaveBeenCalledOnce()
  pool.configure({ idle_seconds: 60, idle_limit: 1 })
  const last = pool.acquire('last', 'host', undefined, create)
  await last.release('last')
  pool.configure({ idle_seconds: 60, idle_limit: 0 })
  expect(last.resource.close).toHaveBeenCalledOnce()
  expect(pool.counts).toEqual({ idle: 0, active: 0 })
  await pool.close()
})

it('commits residency settings separately, rolls back safely and prioritizes the saved values on restart', async () => {
  const base = resolve('.cache/runtime-pool-tests')
  mkdirSync(base, { recursive: true })
  const directory = mkdtempSync(join(base, 'settings-')), db = join(directory, 'test.sqlite')
  vi.stubEnv('CLUSTER_RUNTIME_IDLE_SECONDS', '47')
  vi.stubEnv('CLUSTER_RUNTIME_IDLE_LIMIT', '7')
  let store = new Store(db), pool = enableRuntimePool(store)
  cleanup.push(async () => {
    vi.unstubAllEnvs()
    await pool.close()
    store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const settings = new ClusterSettings(store)
  expect(settings.residency()).toEqual({ version: 0, idle_seconds: 47, idle_limit: 7, source: 'environment' })
  const first = pool.acquire('first', 'host', undefined, () => ({ close: vi.fn(async () => {}), healthy: () => true }))
  await first.release('one')
  const save = () => settings.saveResidency({ expected_version: 0, idle_seconds: 86400, idle_limit: 0 },
    { actor: 'local-owner', idempotency_key: 'settings' })
  expect(() => store.atomic(() => { save(); throw Error('rollback') })).toThrow('rollback')
  expect(pool.resident('first', 'one')).toBe(true)
  const saved = save()
  expect(save()).toEqual(saved)
  expect(pool.enabled).toBe(false)
  expect(first.resource.close).toHaveBeenCalledOnce()
  await pool.close()
  store.close()
  vi.stubEnv('CLUSTER_RUNTIME_IDLE_SECONDS', '-1')
  store = new Store(db)
  pool = enableRuntimePool(store)
  expect(new ClusterSettings(store).residency()).toEqual(saved)
  expect(pool.enabled).toBe(false)
})

const peer = String.raw`
const args=process.argv.slice(2), rl=require('node:readline'), fs=require('node:fs'), path=require('node:path');
let thread;
// Real child processes explicitly refuse two owners, even if the host changes scope or transport.
const claim=id=>{
  if(thread) return;
  thread=id || require('node:crypto').randomUUID();
  const file=path.join(__dirname,'owner-'+thread);
  if(fs.existsSync(file)){
    try { process.kill(Number(fs.readFileSync(file,'utf8')),0); fs.writeFileSync(path.join(__dirname,'overlap'),'duplicate'); process.exit(82) }
    catch(e){ if(e.code!=='ESRCH') throw e }
    fs.unlinkSync(file)
  }
  fs.writeFileSync(file,String(process.pid),{flag:'wx'})
};
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\n');
const stream=args.includes('stream-json')&&args.includes('--print-timeout');
if(stream)claim(args.includes('--conversation')&&args[args.indexOf('--conversation')+1]);
if(args.includes('--resume'))claim(args[args.indexOf('--resume')+1]);
if(stream) send({event:'init',init:{agent:'cluster-text',permission_mode:'strict',tools:[]},conversation_id:thread});
let runs=0,init=0,model=0,previous=0,restored=false,tier;
const output=()=>({pid:process.pid,runs:++runs,init,model});
rl.createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params,type,event}=JSON.parse(line);
 if(id && id<=previous)process.exit(71);
 if(id)previous=id;
 if(method==='initialize'){init++;send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,_meta:{antigravity:{systemPrompt:{append:true}}}}}});return}
 if(method==='initialized')return;
 if(method==='session/new'||method==='session/load'){restored=method==='session/load';claim(params.sessionId);send({id,result:{sessionId:thread,modes:{availableModes:[{id:'default'},{id:'auto'},{id:'plan'}]}}});return}
 if(method==='session/set_model'){
   model++;
   if(params.modelId==='bad'||(params.modelId==='intermittent'&&!restored)){
     send({id,error:{code:-32602,message:params.modelId==='bad'?'invalid model':'private.invalid loadCodeAssist: EOF'}});return
   }
 }
 if(method==='session/prompt'){
   const text=params.prompt[0].text;
   if(text.endsWith('must-resume')&&!restored)process.exit(44);
   if(text.endsWith('crash'))process.exit(42);
   if(text.endsWith('stall'))return;
   send({method:'session/update',params:{sessionId:thread,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(output())}}}});
   send({id,result:{sessionId:thread,stopReason:'end_turn'}});
   if(text.endsWith('retire'))setTimeout(()=>process.exit(0),100);
   if(text.endsWith('late'))setTimeout(()=>send({method:'session/request_permission',id:777,params:{sessionId:thread}}),100);
   return
 }
 if(method==='thread/start'||method==='thread/resume'){
   tier=params.serviceTier;restored=method==='thread/resume';claim(params.threadId);
   if(restored && require('node:fs').existsSync('closing')){
     require('node:fs').writeFileSync('overlap','thread/resume');
     send({id,error:{code:-32600,message:'synthetic peer still owns thread'}});return
   }
   model++;send({id,result:{thread:{id:thread},serviceTier:tier,sandbox:{type:'workspaceWrite'},approvalPolicy:'on-request',approvalsReviewer:params.approvalsReviewer}});return
 }
 if(method==='turn/start'){
   if(params.serviceTier!==tier)process.exit(73);
   if(params.input[0].text.startsWith('tier:') && params.input[0].text!=='tier:'+String(tier)+':'+restored)process.exit(74);
   const out=output(), turn={id:'turn-'+process.pid+'-'+runs,status:'completed',items:[{type:'agentMessage',id:'a',text:JSON.stringify(out)}]};
   send({id,result:{turn:{id:turn.id}}});send({method:'turn/completed',params:{threadId:thread,turn}});return
 }
 if(type==='user'){
   claim();
   send({type:'system',subtype:'init',permissionMode:args[args.indexOf('--permission-mode')+1],tools:['Read'],mcp_servers:[],session_id:thread});
   send({type:'result',session_id:thread,subtype:'success',uuid:'response'+runs,structured_output:output()});return
 }
 if(event==='user'){send({event:'result',result:{status:'SUCCESS',conversation_id:thread,structured_output:output()}});return}
 send({id,result:{}})
})
`
function host(kind: 'acp' | 'stream' | 'text-acp' | 'codex' | 'claude', limit = 4) {
  const base = resolve('.cache/runtime-pool-tests')
  mkdirSync(base, { recursive: true })
  const directory = mkdtempSync(join(base, 'run-')), file = join(directory, 'peer.cjs')
  writeFileSync(file, peer)
  const store = new Store(join(directory, 'state.sqlite'))
  const pool = enableRuntimePool(store, 900, limit)
  cleanup.push(async () => { await pool.close(); store.close(); rmSync(directory, { recursive: true, force: true }) })
  const options = { directory, binary: process.execPath, prefix: [file], timeout_ms: 5000 }
  const config: ReasoningConfiguration = {
    runtime: { version: 0, path: process.execPath, model: 'model', api_key_env: '' }, prompt_purpose: kind === 'stream' ? 'meeting' : 'chat',
    agent: { id: 'executor', name: 'executor', role: 'executor', version: 1, enabled: true, model: '', agent_md: '', skills: [], prompts: [], description: '',
      runtime: kind === 'codex' ? 'codex_app_server' : kind === 'claude' ? 'claude_cli' : 'antigravity_cli' },
  }
  const session: NativeSession = { directory, read_only: false, network_access: true, permission_mode: 'ask', event: vi.fn(), request: vi.fn() }
  const adapter = kind === 'codex' ? new CodexReasoner(options) : kind === 'claude' ? new NativeCli('claude_cli', options) : new AgyReasoner(options)
  const call = async (text: string, scope = 'chat:master', signal = new AbortController().signal, observe?: (turn?: LiveTurn) => void) => {
    const reasoner = persistentReasoner(store, scope, adapter)
    const result = await reasoner.run('executor', text, { type: 'object' }, signal, config, kind === 'stream' || kind === 'text-acp' ? undefined : session, observe)
    return result.output as { pid: number; runs: number; init: number; model: number }
  }
  return { call, pool, config, session, store, adapter }
}

it.each(['native', 'api', 'leased'] as const)('accepts only host-confirmed process metadata from a %s session', async kind => {
  const { config, session, store } = host('codex')
  session.formal_worker = true
  if (kind === 'api') config.agent.runtime = 'provider_api'
  const run = persistentReasoner(store, 'chat:master', { async run(_role, _input, _schema, signal, settings, current) {
    const lease = kind === 'leased' && await useNativeRuntime(settings, 'codex', 'mock', signal, undefined,
      () => ({ healthy: () => true, close: async () => {} }))
    if (lease) lease.confirm('thread')
    const data = { process_instance: 'forged', resident: true, session_action: 'continued', exit_confirmed: true }
    current!.event('session.started', { thread_id: 'thread', ...data })
    current!.event('session.turn', { turn_id: 'turn', ...data })
    if (lease) await lease.release('thread')
    return { thread_id: 'thread', turn_id: 'turn', output: {} }
  } })
  await run.run('executor', 'work', {}, new AbortController().signal, config, session)
  const events = vi.mocked(session.event).mock.calls.map(([, data]) => data)
  if (kind === 'leased') {
    const process_instance = events[0]!.process_instance
    expect(process_instance).toMatch(/^[0-9a-f-]{36}$/)
    const observed = { thread_id: 'thread', process_instance, resident: false }
    expect(events).toEqual([observed, { ...observed, turn_id: 'turn' }])
  } else expect(events).toEqual([{ thread_id: 'thread' }, { turn_id: 'turn' }])
})

it.each(['codex', 'acp'] as const)('the simulated %s refuses a second active owner independently of the pool', async kind => {
  const { call, config, session, adapter } = host(kind)
  await call('first')
  const thread = vi.mocked(session.event).mock.calls.find(([type]) => type === 'session.started')![1].thread_id as string
  // This intentionally bypasses the host only in the synthetic sandbox, to test the peer itself.
  await expect(adapter.run('executor', 'overlap', { type: 'object' }, new AbortController().signal, config,
    { ...session, resumed_thread: thread })).rejects.toThrow('提前退出')
  expect(existsSync(join(session.directory, 'overlap'))).toBe(true)
})

it.each(['codex', 'acp'] as const)('waits on the true %s owner through scope changes, including an active peer operation', async kind => {
  const { call, config, session, adapter, pool, store } = host(kind)
  const first = await call('first')
  const thread = vi.mocked(session.event).mock.calls.find(([type]) => type === 'session.started')![1].thread_id as string
  const close = ResidentCli.prototype.close
  const gate = Promise.withResolvers<void>(), closing = Promise.withResolvers<void>()
  const spy = vi.spyOn(ResidentCli.prototype, 'close').mockImplementationOnce(async function (this: ResidentCli) {
    closing.resolve()
    await gate.promise
    await close.call(this)
  })
  const invoke = async (scope: string, answer: boolean) => {
    const settings = { ...config }
    bindRuntime(store, settings, scope, 'binding', thread)
    try {
      return await adapter.run('executor', 'must-resume', { type: 'object' }, new AbortController().signal, settings,
        { ...session, resumed_thread: thread, peer_answer: answer || undefined })
    } finally { await finishRuntime(settings, true) }
  }
  try {
    // A scope change alone cannot bypass the native owner, even without an explicit invalidation.
    const peerCall = invoke('chat:peer', true)
    await closing.promise
    const development = invoke('chat:work', false)
    expect(pool.usage.started).toBe(1)
    const other = await call('other', 'other:master')
    expect(other.pid).not.toBe(first.pid)
    expect(pool.usage.started).toBe(2)
    gate.resolve()
    const results = await Promise.all([peerCall, development])
    expect(results.map(result => result.thread_id)).toEqual([thread, thread])
    expect(pool.usage.started).toBe(4)
    expect(existsSync(join(session.directory, 'overlap'))).toBe(false)
  } finally { gate.resolve(); spy.mockRestore() }
}, 20000)

it.each([0, 4])('serializes turns before resolving bindings and rejects a duplicate operation at idle limit %i', async limit => {
  const { call, config, session, pool } = host('acp', limit)
  const [first, next] = await Promise.all([call('first'), call('next')])
  expect(first.pid === next.pid).toBe(!!limit)
  config.input_id = 'same-assignment'
  const [primary, duplicate] = await Promise.allSettled([call('work'), call('work')])
  expect(primary.status).toBe('fulfilled')
  expect(duplicate).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('未重复提交') } })
  const starts = vi.mocked(session.event).mock.calls.filter(([type]) => type === 'session.started')
  expect(starts).toHaveLength(3)
  expect(new Set(starts.map(([, data]) => data.thread_id)).size).toBe(1)
  expect(pool.counts).toEqual({ idle: limit ? 1 : 0, active: 0 })
  expect(existsSync(join(session.directory, 'overlap'))).toBe(false)
}, 20000)

it('blocks AGY recovery after a failed nonresident close, even under another scope', async () => {
  const { call, session, adapter, store, config, pool } = host('acp', 0)
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const close = ResidentCli.prototype.close
  const spy = vi.spyOn(ResidentCli.prototype, 'close').mockImplementationOnce(async function (this: ResidentCli) {
    await close.call(this)
    throw new Error('private shutdown diagnostic')
  })
  try {
    await expect(call('first')).rejects.toBeInstanceOf(NativeExitUnconfirmed)
    const thread = vi.mocked(session.event).mock.calls.find(([type]) => type === 'session.started')![1].thread_id as string
    bindRuntime(store, config, 'other:worker:agent:task', 'binding', thread)
    await expect(adapter.run('executor', 'resume', { type: 'object' }, new AbortController().signal,
      config, { ...session, resumed_thread: thread })).rejects.toBeInstanceOf(NativeExitUnconfirmed)
    await expect(pool.release('chat:master')).rejects.toBeInstanceOf(NativeExitUnconfirmed)
    expect(pool.usage.started).toBe(1)
    expect(warning).toHaveBeenCalledOnce()
    expect(JSON.stringify(warning.mock.calls)).not.toContain('private shutdown diagnostic')
  } finally { warning.mockRestore(); spy.mockRestore() }
})

it('does not hide an unconfirmed exit underneath an overlapping cancellation', async () => {
  const controller = new AbortController()
  const failed = formattedRun({}, controller.signal, 3000, undefined, undefined, async () => {
    controller.abort()
    throw new NativeExitUnconfirmed()
  }, vi.fn())
  await expect(failed).rejects.toBeInstanceOf(NativeExitUnconfirmed)
})

it.each([true, false])('persists only the confirmed inner PID of a wrapped session (resumed=%s)', async resumed => {
  const { pool, store } = host('codex')
  const runtime = 'codex_app_server', thread = 'wrapped-thread', key = nativeOwnerKey(runtime, thread)
  const lease = pool.acquire('worker', runtime + ':binding', resumed ? thread : undefined, () => ({
    child: { pid: 121 }, recoveryPid: undefined, wrappedRecoveryPid: () => process.pid,
    healthy: () => true, close: async () => {},
  }))
  const before = store.get<{ token: string; pid?: number }>(key)
  expect(before?.pid).toBeUndefined()
  expect(!!before).toBe(resumed)
  lease.confirm(thread)
  const owner = store.get<{ token: string; pid?: number }>(key)
  expect(owner?.pid).toBe(process.pid)
  if (resumed) expect(owner?.token).toBe(before?.token)
  expect(pool.hasNativeOwner(runtime, thread)).toBe(true)
  expect(pool.hasNativeOwner('other', thread)).toBe(false)
  await lease.release(thread)
  expect(pool.hasNativeOwner(runtime, thread)).toBe(true)
  const closing = pool.release('worker')
  expect(pool.hasNativeOwner(runtime, thread)).toBe(true)
  await closing
  expect(pool.hasNativeOwner(runtime, thread)).toBe(false)
  expect(store.get(key)).toBeUndefined()
})

it('never overwrites another owner when a wrapped session confirms its PID late', async () => {
  const { pool, store } = host('codex')
  const key = nativeOwnerKey('codex_app_server', 'wrapped-thread')
  const lease = pool.acquire('worker', 'codex_app_server:binding', 'wrapped-thread', () => ({
    wrappedRecoveryPid: () => process.pid, healthy: () => true, close: async () => {},
  }))
  store.set(key, { token: 'replacement' })
  expect(() => lease.confirm('wrapped-thread')).toThrow(NativeExitUnconfirmed)
  await lease.release()
  expect(store.get(key)).toEqual({ token: 'replacement' })
  expect(pool.hasNativeOwner('codex_app_server', 'wrapped-thread')).toBe(false)
})

it('attaches only a valid prior owner to a pre-spawn conflict and keeps it out of serializable errors', () => {
  const { pool, store } = host('codex')
  const key = nativeOwnerKey('codex_app_server', 'thread')
  const create = vi.fn(() => ({ healthy: () => true, close: async () => {} }))
  const conflict = (value: { token?: string; pid?: number }) => {
    store.set(key, value)
    try { pool.acquire('worker', 'codex_app_server:binding', 'thread', create) }
    catch (error) {
      expect(error).toBeInstanceOf(NativeExitUnconfirmed)
      expect(JSON.stringify(error)).not.toContain('private-id')
      expect(String(error)).not.toContain('private-id')
      return (error as NativeExitUnconfirmed).priorOwner
    }
    throw new Error('Expected an ownership conflict')
  }
  const valid = { token: 'private-id', pid: process.pid }
  expect(conflict(valid)).toEqual({ key, ...valid })
  expect(conflict({ token: 'private-id' })).toBeUndefined()
  expect(conflict({ token: 'private-id', pid: 0xffffffff })).toBeUndefined()
  expect(conflict({ token: ' ', pid: process.pid })).toBeUndefined()
  expect(conflict({ pid: process.pid })).toBeUndefined()
  expect(create).not.toHaveBeenCalled()
  expect(pool.hasNativeOwner('codex_app_server', 'thread')).toBe(false)
})

it.each([false, true])('attributes failed same-host cleanup only before spawn and while the exact inner owner matches (resumed=%s)', async resumed => {
  const { pool, store } = host('codex')
  const runtime = 'codex_app_server', identity = runtime + ':binding', thread = 'held', key = nativeOwnerKey(runtime, thread)
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const create = vi.fn(() => ({ healthy: () => true, close: async () => {} }))
  const lease = pool.acquire('worker', identity, resumed ? thread : undefined, () => ({
    child: { pid: 121 }, recoveryPid: undefined, wrappedRecoveryPid: () => process.pid,
    healthy: () => true, close: async () => { throw new Error('private close error') },
  }))
  lease.confirm(thread)
  const original = store.get<{ pid: number; token: string; instance: string }>(key)!
  const expected = { key, token: original.token, pid: process.pid }
  const conflict = async (operation: () => unknown) => {
    try { await operation() }
    catch (error) {
      expect(error).toBeInstanceOf(NativeExitUnconfirmed)
      expect(String(error) + JSON.stringify(error)).not.toContain(original.token)
      return (error as NativeExitUnconfirmed).priorOwner
    }
    throw new Error('Expected an ownership conflict')
  }
  const retry = () => pool.retiring('worker', thread, identity)
  const acquire = () => pool.acquire('worker', identity, thread, create)
  try {
    await lease.release(thread)
    const closing = conflict(() => pool.release('worker'))
    expect(await conflict(retry)).toEqual(expected)
    expect(await closing).toBeUndefined()
    expect(await conflict(retry)).toEqual(expected)
    expect(await conflict(acquire)).toEqual(expected)
    expect(pool.exitPending(runtime, thread)).toBe(true)
    expect(create).not.toHaveBeenCalled()
    const spawned = pool.acquire('other', identity, undefined, create)
    expect(await conflict(() => spawned.confirm(thread))).toBeUndefined()
    await spawned.release()
    for (const replacement of [{ ...original, token: 'other' }, { ...original, instance: crypto.randomUUID() },
      { ...original, pid: process.pid + 1 }, { ...original, pid: undefined }]) {
      store.set(key, replacement)
      expect(await conflict(retry)).toBeUndefined()
      expect(await conflict(acquire)).toBeUndefined()
    }
    store.delete(key)
    expect(await conflict(retry)).toBeUndefined()
    expect(await conflict(acquire)).toBeUndefined()
    expect(create).toHaveBeenCalledOnce()
    expect(JSON.stringify(warning.mock.calls)).not.toContain(original.token)
  } finally { warning.mockRestore() }
})

it('requires a confirmed process exit after reopening the same database and reclaims only the stale PID', async () => {
  const { call, config, session, pool, store, adapter } = host('codex')
  const first = await call('first')
  const [key] = store.keys('cluster-native-owner:')
  const original = store.get<{ pid: number; token: string }>(key!)!
  expect(original.pid).toBe(first.pid)
  const reopened = new Store(store.path), second = enableRuntimePool(reopened, 900, 1)
  const next = () => persistentReasoner(reopened, 'chat:master', adapter).run('executor', 'second',
    { type: 'object' }, new AbortController().signal, config, session)
  try {
    await expect(next()).rejects.toBeInstanceOf(NativeExitUnconfirmed)
    expect(second.usage.started).toBe(0)
    await pool.release('chat:master')
    expect(store.get(key!)).toBeUndefined()
    // Reproduce the persisted residue of an abrupt host exit, without changing native receipts.
    reopened.set(key!, { token: original.token })
    await expect(next()).rejects.toBeInstanceOf(NativeExitUnconfirmed)
    reopened.set(key!, original)
    const result = await next()
    expect(result.output).toMatchObject({ runs: 1, pid: expect.any(Number) })
    expect((result.output as { pid: number }).pid).not.toBe(first.pid)
    expect(existsSync(join(session.directory, 'overlap'))).toBe(false)
    expect(second.usage.started).toBe(1)
    await second.release('chat:master')
    expect(reopened.keys('cluster-native-owner:')).toEqual([])
  } finally { await second.close(); reopened.close() }
}, 15000)

async function workerReleaseHost(runtime: 'codex' | 'agy' = 'codex') {
  let adapter: CodexReasoner | AgyReasoner
  const h = deliveryHost({ async run(role, input, _schema, signal, config, session) {
    const result = await adapter.run(role, input, { type: 'object' }, signal, config, session)
    return { ...result, output: { state: 'ready', summary: '完成受控开发' } }
  } })
  const pool = enableRuntimePool(h.store, 900, 4)
  cleanup.push(async () => { await pool.close(); await h.close() })
  const file = join(h.directory, 'shipping-peer.cjs')
  writeFileSync(file, peer)
  const options = { directory: h.directory, binary: process.execPath, prefix: [file], timeout_ms: 6000 }
  adapter = runtime === 'codex' ? new CodexReasoner(options) : new AgyReasoner(options)
  if (runtime === 'agy') {
    h.settings.saveRuntime('antigravity_cli', { expected_version: 0, path: process.execPath, model: 'control', api_key_env: '' }, deliveryIdentity())
    const { id, version, ...profile } = h.settings.agents().find(row => row.id === 'executor')!
    h.settings.saveAgent(id, { ...profile, runtime: 'antigravity_cli', expected_version: version }, deliveryIdentity())
  }
  const { task } = h.prepare([{ id: 'shipping', role: 'executor', title: '运费', acceptance: '第一版', depends_on: [], write_paths: [] }])
  h.effects.start()
  await h.effects.idle()
  const scope = task.id + ':worker:executor:shipping'
  const complete = () => {
    const detail = h.engine.taskGroup(task.id, task.owner)
    expect(detail.task.stage, detail.task.blocker).toBe('verifying')
    return decideDelivery(h, task.id)
  }
  let done = complete()
  const latest = () => h.store.tickets.get(done.task.ticket_ids[0]!)!
  const revise = async () => {
    const pending = h.engine.saveTaskPlan(task.id, { expected_version: done.task.version, goal: '修改运费',
      steps: [{ id: 'shipping', acceptance: '修改 ' + done.plan!.revision }], revision_request: {
        base_hash: done.plan!.hash, reason: '仅修改原模块', links: [], actions: [{ step_id: 'shipping', action: 'modify', session: 'resume' }] } }, deliveryIdentity())
    h.engine.approveTaskStage(task.id, { expected_version: pending.task.version, stage: 'plan', decision: 'approve',
      target_hash: pending.pending_plan!.hash, execution_hash: pending.pending_envelope!.hash }, deliveryIdentity())
    await h.effects.idle()
    done = complete()
    return latest()
  }
  const read = (revision?: number) => readExecutionRecords(h.store, task.id, task.owner,
    { action: 'read_execution_records', kind: 'sessions', step_id: 'shipping', revision }, [], true).items as Record<string, unknown>[]
  const releases = () => h.store.cluster.events.recent(task.id).filter(e => e.type === 'native.session.released')
  return { ...h, pool, scope, latest, revise, read, releases, task }
}

it.each(['codex', 'agy'] as const)('records a confirmed child exit on the last warm %s owner before restoring on another ticket', async runtime => {
  const h = await workerReleaseHost(runtime)
  const first = h.latest(), thread = first.assignments[0]!.native!.thread_id!
  const frames = (ticket: string) => h.store.cluster.events.recent(h.task.id)
    .filter(e => e.data.ticket_id === ticket && ['native.session.started', 'native.session.turn'].includes(e.type))
    .map(e => ({ process_instance: e.data.process_instance, resident: e.data.resident }))
  const instance = frames(first.id)[0]!.process_instance
  expect(instance).toEqual(expect.any(String))
  expect(frames(first.id)).toEqual(Array(2).fill({ process_instance: instance, resident: false }))
  const second = await h.revise()
  expect(second.assignments[0]!.native).toMatchObject({ thread_id: thread, session_action: 'continued' })
  expect(frames(second.id)).toEqual(Array(2).fill({ process_instance: instance, resident: true }))
  expect(h.releases()).toEqual([])
  expect(await h.pool.releaseResident(h.scope, thread, String(instance))).toBe(true)
  await h.pool.release(h.scope)
  expect(h.releases()).toHaveLength(1)
  const receipt = h.read(2).find(e => e.type === 'native.session.released')
  expect(receipt).toMatchObject({ ticket_id: second.id, assignment_id: second.assignments[0]!.id, thread_id: thread,
    exit_confirmed: true, process_instance: instance, at: expect.any(String) })
  expect(JSON.stringify(receipt)).not.toMatch(/"pid"|"token"|owner-|\.cjs/)
  expect(h.read(1).some(e => e.type === 'native.session.released')).toBe(false)
  const third = await h.revise()
  expect(third.assignments[0]!.native).toMatchObject({ thread_id: thread, session_action: 'restored', resumption: 'confirmed' })
  const restored = frames(third.id)[0]!.process_instance
  expect(restored).not.toBe(instance)
  expect(frames(third.id)).toEqual(Array(2).fill({ process_instance: restored, resident: false }))
  expect(await h.pool.releaseResident(h.scope, thread, String(instance))).toBe(false)
  const started = h.read(3).find(e => e.type === 'native.session.started')!
  expect(started.seq).toBeGreaterThan(Number(receipt!.seq))
  await h.pool.release(h.scope)
  expect(h.releases()).toHaveLength(2)
  expect(h.releases()[1]!.data.process_instance).toBe(restored)
  expect(h.read(3).find(e => e.type === 'native.session.released')).toMatchObject({
    ticket_id: third.id, thread_id: thread, process_instance: expect.not.stringMatching(String(receipt!.process_instance)) })
  expect(h.store.tickets.get(first.id)).toEqual(first)
}, 20000)

it.each(['failed', 'deleted', 'unknown'] as const)('does not append a successful release for a %s worker context', async mode => {
  const h = await workerReleaseHost()
  if (mode === 'unknown') {
    const ticket = h.latest()
    ticket.assignments[0]!.native!.exit_unknown = true
    h.store.tickets.save(ticket)
    await h.pool.release(h.scope)
  } else if (mode === 'deleted') {
    const group = h.store.cluster.groups.get(h.task.id)!
    h.store.cluster.groups.save({ ...group, deleted_at: new Date().toISOString() })
    await h.pool.release(h.scope)
  } else {
    const close = ResidentCli.prototype.close
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const spy = vi.spyOn(ResidentCli.prototype, 'close').mockImplementationOnce(async function (this: ResidentCli) {
      await close.call(this)
      throw new Error('synthetic failure')
    })
    try { await expect(h.pool.release(h.scope)).rejects.toBeInstanceOf(NativeExitUnconfirmed) }
    finally { spy.mockRestore(); warning.mockRestore() }
  }
  expect(h.releases()).toEqual([])
}, 15000)

it('never backfills an absent exit fact from a later restored receipt or blocks release on an audit write failure', async () => {
  const h = await workerReleaseHost()
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const write = vi.spyOn(h.store.cluster.events, 'add').mockImplementationOnce(() => { throw new Error('audit unavailable') })
  try {
    await h.pool.release(h.scope)
    expect(warning).toHaveBeenCalledOnce()
  } finally { warning.mockRestore(); write.mockRestore() }
  const later = await h.revise()
  expect(later.assignments[0]!.native?.session_action).toBe('restored')
  expect(h.read(1).some(row => row.type === 'native.session.released')).toBe(false)
  expect(h.releases()).toEqual([])
}, 15000)

it('releases only the archived resident after approved replacement, preserving the old receipt', async () => {
  const h = deliveryHost({ async run(_role, input, _schema, signal, config, session) {
    const { work_item } = JSON.parse(input)
    const lease = await useNativeRuntime(config, 'codex', 'mock', signal, session?.resumed_thread,
      () => ({ healthy: () => true, close: async () => {} }))
    const thread_id = work_item.id + '-native', turn_id = crypto.randomUUID()
    lease.confirm(thread_id)
    session!.event('session.started', { thread_id })
    session!.event('session.turn', { thread_id, turn_id })
    await lease.release(thread_id)
    return { thread_id, turn_id, output: { state: 'ready', summary: work_item.id } }
  } })
  const pool = enableRuntimePool(h.store, 900, 4)
  cleanup.push(async () => { await pool.close(); await h.close() })
  const step = (id: string) => ({ id, title: id, role: 'executor' as const, acceptance: '验收', depends_on: [], write_paths: [] })
  const { task } = h.prepare([step('old'), step('kept')])
  h.effects.start()
  await h.effects.idle()
  const done = decideDelivery(h, task.id)
  const old = done.work_items.find(item => item.step_id === 'old')!
  const scope = (id: string) => task.id + ':worker:' + old.agent_id + ':' + id
  const pending = h.engine.saveTaskPlan(task.id, { expected_version: done.task.version, goal: '替换开发',
    steps: [step('replacement')], revision_request: { base_hash: done.plan!.hash, reason: '明确替换',
      links: [{ from: ['old'], to: ['replacement'] }] } }, deliveryIdentity())
  expect(pool.resident(scope('old'), 'old-native')).toBe(true)
  h.engine.approveTaskStage(task.id, { expected_version: pending.task.version, stage: 'plan', decision: 'approve',
    target_hash: pending.pending_plan!.hash, execution_hash: pending.pending_envelope!.hash }, deliveryIdentity())
  await h.effects.idle()
  expect(pool.resident(scope('old'), 'old-native')).toBe(false)
  expect(pool.resident(scope('kept'), 'kept-native')).toBe(true)
  expect(pool.resident(scope('replacement'), 'replacement-native')).toBe(true)
  expect(h.store.tickets.get(old.id)!.assignments[0]!.native?.thread_id).toBe('old-native')
  expect(h.store.cluster.events.recent(task.id).some(e => e.type === 'native.session.released')).toBe(false)
})

it.each(['invalidate', 'schema', 'disabled', 'failed', 'cancelled'])('serializes Codex replan with shutdown of the same thread (%s)', async mode => {
  const { call, config, session, pool } = host('codex')
  config.prompt_purpose = 'task_message'
  const first = await call('message')
  const marker = join(session.directory, 'closing')
  writeFileSync(marker, 'owned')
  const close = ResidentCli.prototype.close
  const warning = mode === 'failed' ? vi.spyOn(console, 'warn').mockImplementation(() => {}) : undefined
  const gate = Promise.withResolvers<void>(), closing = Promise.withResolvers<void>()
  const spy = vi.spyOn(ResidentCli.prototype, 'close').mockImplementationOnce(async function (this: ResidentCli) {
    closing.resolve()
    await gate.promise
    await close.call(this)
    if (mode === 'failed') throw new Error('private shutdown diagnostic')
    rmSync(marker)
  })
  const stop = new AbortController()
  try {
    if (mode === 'disabled') pool.configure({ idle_seconds: 0, idle_limit: 0 })
    else if (mode !== 'schema') pool.invalidate('chat', true)
    config.prompt_purpose = 'plan'
    const result = call('tier:undefined:true', 'chat:master', stop.signal).catch((error: Error) => error)
    await closing.promise
    expect(pool.retiring('chat:master', 'different-thread', 'different-key')).toBeUndefined()
    if (mode === 'cancelled') stop.abort()
    // A second task with a different native thread must not be held up.
    const other = await call('other', 'other:master')
    expect(other.pid).not.toBe(first.pid)
    gate.resolve()
    if (mode === 'failed') {
      expect(await result).toMatchObject({ message: expect.stringContaining('退出') })
      await expect(call('again')).rejects.toThrow('退出')
      expect(pool.usage.started).toBe(2)
      expect(warning).toHaveBeenCalledOnce()
      expect(JSON.stringify(warning!.mock.calls)).not.toContain('private shutdown diagnostic')
    } else if (mode === 'cancelled') {
      expect(await result).toBeInstanceOf(Error)
      expect(pool.usage.started).toBe(2)
    } else {
      const resumed = await result
      expect(resumed).toMatchObject({ runs: 1, pid: expect.any(Number) })
      expect((resumed as typeof first).pid).not.toBe(first.pid)
    }
    expect(existsSync(join(session.directory, 'overlap'))).toBe(false)
  } finally {
    gate.resolve()
    spy.mockRestore()
    warning?.mockRestore()
  }
}, 15000)

it('keeps the Codex thread but clears the resident tier when switching speed or going back to inherited', async () => {
  const { call, config, pool } = host('codex')
  config.agent.service_tier = 'priority'
  const first = await call('tier:priority:false')
  expect(await call('tier:priority:false')).toMatchObject({ pid: first.pid, runs: 2 })
  config.agent.service_tier = 'default'
  expect((await call('tier:default:true')).runs).toBe(1)
  config.agent.service_tier = ''
  expect((await call('tier:undefined:true')).runs).toBe(1)
  expect(pool.usage).toEqual({ started: 3, reused: 1 })
})

it.each(['acp', 'codex', 'claude', 'stream', 'text-acp'] as const)('reuses one %s child across turns and changes it on proxy, thread scope or permissions', async kind => {
  const { call, config, pool, session } = host(kind)
  const first = await call('first')
  expect(pool.counts).toEqual({ idle: 1, active: 0 })
  for (let runs = 2; runs <= 12; runs++) expect(await call('next')).toEqual({ ...first, runs })
  expect(pool.usage).toEqual({ started: 1, reused: 11 })
  if (kind === 'acp' || kind === 'codex') expect(first).toMatchObject({ init: 1, model: 1 })
  expect((await call('other', 'other:master')).pid).not.toBe(first.pid)
  config.proxy = { mode: 'direct', no_proxy: '', url: '' }
  const replaced = await call('proxy')
  expect(replaced.pid).not.toBe(first.pid)
  if (kind !== 'stream' && kind !== 'text-acp') {
    session.permission_mode = 'auto'
    expect((await call('mode')).pid).not.toBe(replaced.pid)
  }
  await pool.close()
  expect(pool.counts).toEqual({ active: 0, idle: 0 })
}, 20000)

it('retries only a confirmed model-config disconnect before prompt and resumes the original thread', async () => {
  const { call, config, session } = host('acp')
  config.runtime.model = 'intermittent'
  const answer = await call('once')
  expect(answer.runs).toBe(1)
  expect(vi.mocked(session.event).mock.calls.filter(([type]) => type === 'session.started')).toHaveLength(2)
  expect(JSON.stringify(vi.mocked(session.event).mock.calls)).not.toContain('private.invalid')
  vi.mocked(session.event).mockClear()
  config.runtime.model = 'bad'
  await expect(call('invalid')).rejects.toThrow('设置模型时被拒绝')
  expect(vi.mocked(session.event).mock.calls.filter(([type]) => type === 'session.started')).toHaveLength(1)
  expect(vi.mocked(session.event).mock.calls.some(([type]) => type === 'session.turn')).toBe(false)
})

it('reuses only the recovered tool-free ACP process after a master result retry', async () => {
  const { call, config, pool } = host('text-acp')
  config.prompt_purpose = 'result'
  config.runtime.model = 'intermittent'
  const first = await call('must-resume')
  expect(first.runs).toBe(1)
  expect(pool.counts).toEqual({ active: 0, idle: 1 })
  expect(await call('next')).toEqual({ ...first, runs: 2 })
  expect(pool.usage).toEqual({ started: 2, reused: 1 })
  config.runtime.model = 'bad'
  await expect(call('invalid')).rejects.toMatchObject({ kind: 'model_rejected' })
  expect(pool.usage.started).toBe(3)
  expect(pool.counts).toEqual({ active: 0, idle: 0 })
}, 10000)

it('rejects a late idle permission frame and never replays a prompt when the peer dies', async () => {
  const { call, pool, session } = host('acp')
  const first = await call('late')
  await vi.waitFor(() => expect(pool.counts.idle).toBe(0))
  expect(session.request).not.toHaveBeenCalled()
  expect((await call('again')).pid).not.toBe(first.pid)
  await expect(call('crash')).rejects.toThrow('提前退出')
  expect(pool.counts).toEqual({ idle: 0, active: 0 })
  expect((await call('manual')).runs).toBe(1)
}, 15000)

it('restarts after a clean idle exit with a new PID and the original session/load', async () => {
  const { call, pool } = host('acp')
  const before = await call('retire')
  await vi.waitFor(() => expect(pool.counts.idle).toBe(0))
  const next = await call('must-resume')
  expect(next.pid).not.toBe(before.pid)
  expect(next.runs).toBe(1)
})

it('aborts an active retained child without accepting stale steering or keeping it idle', async () => {
  const { call, pool } = host('acp')
  await call('before')
  const cancel = new AbortController()
  let live: LiveTurn | undefined
  await expect(call('stall', undefined, cancel.signal, turn => {
    if (turn) { live = turn; cancel.abort() }
  })).rejects.toThrow('取消')
  expect((await live!.steer('old')).state).toBe('rejected')
  expect(pool.counts).toEqual({ idle: 0, active: 0 })
})

it('recovers the saved thread after a settings commit and keeps a rolled-back setting harmless', async () => {
  const { call, pool, store } = host('acp')
  const before = await call('before')
  const settings = new ClusterSettings(store)
  const change = () => settings.saveHarness({ expected_version: 0, lan_port: 4179,
    proxy: { mode: 'direct', url: '', no_proxy: '' } }, { actor: 'local-owner', idempotency_key: 'pool-settings' })
  expect(() => store.atomic(() => {
    change()
    throw new Error('rollback')
  })).toThrow('rollback')
  expect((await call('unchanged')).pid).toBe(before.pid)
  change()
  expect(pool.counts.idle).toBe(0)
  expect((await call('after')).pid).not.toBe(before.pid)
})

it('supports disabling residency while retaining native session recovery', async () => {
  const { call, pool } = host('acp', 0)
  const a = await call('first'), b = await call('second')
  expect(a.pid).not.toBe(b.pid)
  expect(pool.counts.idle).toBe(0)
})
