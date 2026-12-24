/** Real pipes and SQLite, synthetic CLI peers. No accounts, endpoints or production data. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { Store } from '../src/app/store.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import { RuntimePool, enableRuntimePool } from '../src/cluster/runtime-pool.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import { CodexReasoner, type LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { vi.useRealTimers(); for (const dispose of cleanup.splice(0)) await dispose() })

it('keeps active calls separate from idle LRU and defers invalidation until release', async () => {
  vi.useFakeTimers()
  const pool = new RuntimePool(1000, 1)
  const create = () => ({ close: vi.fn(async () => {}), healthy: () => true })
  const active = pool.acquire('busy', 'a', undefined, create)
  expect(() => pool.acquire('busy', 'b', undefined, create)).toThrow('活动轮次')
  const a = pool.acquire('a', 'a', undefined, create)
  await a.release('thread')
  const b = pool.acquire('b', 'b', undefined, create)
  await b.release('thread')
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

const peer = String.raw`
const args=process.argv.slice(2), rl=require('node:readline'), thread='stable';
const send=value=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\n');
const stream=args.includes('stream-json')&&args.includes('--print-timeout');
if(stream) send({event:'init',init:{agent:'cluster-text',permission_mode:'strict',tools:[]},conversation_id:thread});
let runs=0,init=0,model=0,previous=0,restored=false;
const output=()=>({pid:process.pid,runs:++runs,init,model});
rl.createInterface({input:process.stdin}).on('line',line=>{
 const {id,method,params,type,event}=JSON.parse(line);
 if(id && id<=previous)process.exit(71);
 if(id)previous=id;
 if(method==='initialize'){init++;send({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,_meta:{antigravity:{systemPrompt:{append:true}}}}}});return}
 if(method==='initialized')return;
 if(method==='session/new'||method==='session/load'){restored=method==='session/load';send({id,result:{sessionId:thread,modes:{availableModes:[{id:'default'},{id:'auto'},{id:'plan'}]}}});return}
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
   model++;send({id,result:{thread:{id:thread},sandbox:{type:'workspaceWrite'},approvalPolicy:'on-request',approvalsReviewer:'auto_review'}});return
 }
 if(method==='turn/start'){
   const out=output(), turn={id:'turn'+runs,status:'completed',items:[{type:'agentMessage',id:'a',text:JSON.stringify(out)}]};
   send({id,result:{turn:{id:turn.id}}});send({method:'turn/completed',params:{threadId:thread,turn}});return
 }
 if(type==='user'){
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
  return { call, pool, config, session, store }
}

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
