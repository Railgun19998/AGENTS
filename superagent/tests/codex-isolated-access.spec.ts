/** A real stdio child records what the adapter submits. Optional local Codex
 * coverage below uses the installed client with a synthetic loopback provider. */
import { afterEach, expect, it, vi } from 'vitest'
import { createFixtureWorktree } from './fixtures/workspace-git.ts'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { bindRuntime, enableRuntimePool, finishRuntime } from '../src/cluster/runtime-pool.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import { approvalDecision, nativeApproval, networkOnly, projectOperation, scopeReview } from '../src/cluster/operation-scope.ts'

const cleanup = new Set<string>()
afterEach(() => {
  for (const root of cleanup) {
    if (dirname(resolve(root)) !== resolve(tmpdir()) || !basename(root).startsWith('codex-isolated-')) throw Error('unexpected test root')
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
  cleanup.clear()
})
function fixture(direct = false) {
  const root = mkdtempSync(join(tmpdir(), 'codex-isolated-'))
  cleanup.add(root)
  const directory = direct ? join(root, 'project') : createFixtureWorktree(root)
  if (direct) mkdirSync(directory)
  const capture = join(root, 'messages.jsonl')
  const script = join(root, 'app.cjs')
  writeFileSync(script, `
    const fs = require('node:fs'), [mode, capture] = process.argv.slice(2)
    const send = value => console.log(JSON.stringify(value))
    const finish = () => send({method:'turn/completed',params:{threadId:'thread',turn:{id:'turn',status:'completed',
      items:[{id:'final',type:'agentMessage',phase:'final_answer',text:'{"ok":true}'}]}}})
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { method, id, params, result } = JSON.parse(line)
      if (id === 'write-direct' && result) {
        send({method:'item/completed',params:{threadId:'thread',turnId:'turn',
          item:{type:'dynamicToolCall',id,tool:'agents_write_text',success:result.success,status:result.success?'completed':'failed'}}})
        return finish()
      }
      if (id === 'approval' && result !== undefined) {
        fs.appendFileSync(capture, JSON.stringify({method:'decision',params:result}) + '\\n')
        return finish()
      }
      fs.appendFileSync(capture, JSON.stringify({method,params}) + '\\n')
      if (method === 'initialize') return send({id,result:{}})
      if (method === 'config/read') {
        const windows = { sandbox: mode === 'unverified' ? 'disabled' : 'unelevated' }
        return send({id,result:{config:{windows},layers:mode === 'missing-layer' ? [] :
          [{name:{type:'sessionFlags'},config:{windows}}]}})
      }
      if (method === 'thread/start' || method === 'thread/resume') {
        if (mode === 'gone') return send({id,error:{code:-32602,message:'thread not found: thread'}})
        const tools = require('node:path').join(require('node:path').dirname(capture),'tools.json')
        if (method === 'thread/start') fs.writeFileSync(tools, JSON.stringify(params.dynamicTools || []))
        const declared = JSON.parse(fs.readFileSync(tools,'utf8'))
        if (mode === 'wrong-tools') declared[0].inputSchema = {type:'string'}
        const read = params.sandbox === 'read-only'
        const networkAccess = mode === 'missing-network' ? undefined : mode === 'online' ? true :
          read || mode === 'offline' ? false : params.config.sandbox_workspace_write.network_access
        const sandbox = read ? {type:'readOnly',networkAccess} : {
          type: mode === 'unrestricted' ? 'dangerFullAccess' : 'workspaceWrite', networkAccess,
          writableRoots: mode === 'extra-root' ? [require('node:path').dirname(process.cwd())] :
            params.config.sandbox_workspace_write.writable_roots.filter(root => root !== params.cwd),
          excludeTmpdirEnvVar: mode !== 'allow-tmp', excludeSlashTmp: true,
        }
        return send({id,result:{thread:{id:mode==='wrong-id'?'another':'thread'},cwd:process.cwd(),sandbox,
          dynamicTools:mode==='missing-tools'?undefined:declared,
          runtimeWorkspaceRoots:mode==='old-roots'?[process.cwd(),require('node:path').dirname(process.cwd())]:params.runtimeWorkspaceRoots,
          approvalsReviewer:params.approvalsReviewer,approvalPolicy:params.approvalPolicy}})
      }
      if (method === 'turn/start') {
        send({id,result:{turn:{id:'turn'}}})
        if (mode==='file-only') return send({id:'write-direct',method:'item/tool/call',
          params:{threadId:'thread',turnId:'turn',callId:'write-direct',tool:'agents_write_text',
            arguments:{file_path:'out/sample.txt',content:'created'}}})
        if (mode.startsWith('approve-')) {
          const fields = {threadId:'thread',turnId:'turn',itemId:'tool'}
          const request = (type, extra) => send({id:'approval',method:'item/'+type+'/requestApproval',params:{...fields,...extra}})
          const networkApprovalContext = {host:'example.invalid', protocol:'https', port:443}
          switch(mode.slice(8)) {
            case 'network': return request('commandExecution',{networkApprovalContext})
            case 'network-permissions': return request('permissions',{permissions:{network:{enabled:true}}})
            case 'mixed': return request('commandExecution',{networkApprovalContext,command:'synthetic'})
            case 'scope': return request('permissions',{permissions:{network:{enabled:true},fileSystem:{write:['other']}}})
            case 'inside-grant': case 'outside-grant': case 'private-grant': {
              const file = require('node:path').resolve(mode.endsWith('private-grant')?'.git/config':mode.endsWith('outside-grant')?'../other':'sample.txt')
              return request('permissions',{permissions:{network:{enabled:true},fileSystem:{write:[file]}}})
            }
            case 'extra': return request('commandExecution',{command:'synthetic',additionalPermissions:{fileSystem:{write:['other']}}})
            case 'no-item': return request('commandExecution',{itemId:undefined,command:'synthetic'})
            case 'inside-command': return request('commandExecution',{command:'Get-Content -LiteralPath sample.txt',cwd:process.cwd()})
            case 'outside-command': return request('commandExecution',{command:'Get-Content -LiteralPath ../outside.txt',cwd:process.cwd()})
            case 'inside-file': case 'outside-file': case 'move-file': case 'retarget-file': {
              const path=mode.endsWith('outside-file')?'../outside.txt':'sample.txt'
              const kind={type:'update',move_path:mode.endsWith('move-file')?'../destination.txt':null}
              send({method:'item/started',params:{threadId:'thread',turnId:'turn',item:{id:'tool',type:'fileChange',
                changes:[{path,kind,diff:'private-patch-body'}]}}})
              if (mode.endsWith('retarget-file')) send({method:'item/fileChange/patchUpdated',params:{
                ...fields,changes:[{path,kind,movePath:'../destination.txt',diff:'private-patch-body'}]}})
              return request('fileChange',{reason:'synthetic'})
            }
            case 'root': return request('fileChange',{grantRoot:'outside'})
            case 'file': return request('fileChange',{reason:'synthetic'})
            case 'stale': return request('commandExecution',{turnId:'old',command:'synthetic'})
            default: return request('commandExecution',{command:'synthetic',cwd:process.cwd()})
          }
        }
        finish()
      }
    })`)
  const request = vi.fn(async () => ({ decision: 'decline' }))
  const session: NativeSession = { directory, resourceBoundary: 'workspace',
    ...(direct ? { direct_workspace: true } : { isolated_workspace: true }),
    resourcePaths: ['.'], permission_mode: 'full', read_only: false, no_subagents: true,
    network_access: true, resource: async () => {}, request, event: vi.fn(), assertWork: vi.fn() }
  const run = (mode: string, changes: Partial<NativeSession> = {}, configuration?: ReasoningConfiguration) =>
    new CodexReasoner({ binary: process.execPath, prefix: [script, mode, capture], timeout_ms: 8000 })
      .run('orchestrator', 'synthetic input', {}, AbortSignal.timeout(10000), configuration, { ...session, ...changes })
  const messages = (name: string) => !existsSync(capture) ? [] : readFileSync(capture, 'utf8').trim().split('\n')
    .map(row => JSON.parse(row)).filter(record => record.method === name).map(record => record.params)
  return { root, directory, request, run, messages }
}

it('writes an exact new file via a dynamic host tool without granting the containing directory', async () => {
  const h = fixture(true)
  const request = vi.fn(async () => ({ decision: 'accept' })), resource = vi.fn(async () => {})
  await expect(h.run('file-only', { network_access: false,
    formal_worker: true, resourcePaths: ['out/sample.txt'], resource, request })).resolves.toMatchObject({ output: { ok: true } })
  expect(h.messages('thread/start')).toMatchObject([{ cwd: h.directory, sandbox: 'read-only', approvalPolicy: 'never',
    dynamicTools: expect.arrayContaining([expect.objectContaining({name: 'agents_write_text'})]) }])
  expect(h.messages('turn/start')).toMatchObject([{ sandboxPolicy: { type: 'readOnly', networkAccess: false } }])
  expect(request).toHaveBeenCalledOnce()
  expect(resource).toHaveBeenCalledWith(expect.objectContaining({ phase: 'acquire', paths: ['out/sample.txt'], full: true }))
  expect(resource).toHaveBeenCalledWith(expect.objectContaining({ phase: 'release', paths: ['out/sample.txt'] }))
  expect(readFileSync(join(h.directory, 'out/sample.txt'), 'utf8')).toBe('created')
}, 15000)

it('keeps approved directories writable beside exact files and refreshes scratch and callbacks on resume', async () => {
  const h = fixture(true), deploy = join(h.directory, 'deploy'), server = join(h.directory, 'server')
  mkdirSync(deploy); mkdirSync(server)
  const grant = { formal_worker: true, host_review: true, permission_mode: 'auto',
    resourcePaths: ['out/sample.txt', 'deploy', 'server', 'pending'] } as const
  const first = vi.fn(async () => ({ decision: 'decline' }))
  const second = vi.fn(async () => ({ decision: 'accept' }))
  const session = { ...grant, resourcePaths: [...grant.resourcePaths] }
  await h.run('file-only', { ...session, request: first })
  expect(existsSync(join(h.directory, 'out'))).toBe(false)
  mkdirSync(join(h.directory, 'pending'))
  await h.run('file-only', { ...session, request: second, resumed_thread: 'thread' })
  expect(first).toHaveBeenCalledOnce()
  expect(second).toHaveBeenCalledOnce()
  expect(readFileSync(join(h.directory, 'out/sample.txt'), 'utf8')).toBe('created')
  const [start] = h.messages('thread/start'), [resume] = h.messages('thread/resume')
  expect(start.dynamicTools).toHaveLength(3)
  expect(resume.threadId).toBe('thread')
  expect(resume.dynamicTools).toBeUndefined()
  const temp = [start, resume].map((registration, i) => {
    const scratch = registration.config.shell_environment_policy.set.TEMP
    expect(registration.config.shell_environment_policy.set).toEqual({ TEMP: scratch, TMP: scratch, TMPDIR: scratch })
    expect(existsSync(scratch)).toBe(false)
    const roots = [deploy, server, ...i ? [join(h.directory, 'pending')] : [], scratch]
    expect(registration).toMatchObject({ cwd: deploy, runtimeWorkspaceRoots: roots, approvalPolicy: 'on-request',
      sandbox: 'workspace-write', config: { sandbox_workspace_write: { writable_roots: roots, exclude_tmpdir_env_var: true, exclude_slash_tmp: true } } })
    expect(h.messages('turn/start')[i]).toMatchObject({ cwd: deploy, runtimeWorkspaceRoots: roots,
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: roots, excludeTmpdirEnvVar: true, excludeSlashTmp: true } })
    return scratch
  })
  expect(temp[0]).not.toBe(temp[1])
}, 15000)

it.each(['wrong-id', 'wrong-tools', 'missing-tools', 'old-roots', 'gone'])('halts a cold worker before input for %s', async mode => {
  const h = fixture(true)
  mkdirSync(join(h.directory, 'deploy'))
  const session = { formal_worker: true as const, resourcePaths: ['out/sample.txt', 'deploy'] }
  await h.run('ok', session)
  const failed = h.run(mode, { ...session, resumed_thread: 'thread' })
  if (mode === 'gone') await expect(failed).rejects.toThrow('原生运行时确认无法加载指定会话')
  else await expect(failed).rejects.toThrow(mode === 'wrong-id' ? /编号不匹配/ : mode === 'old-roots' ? /可写目录/ : /动态工具/)
  if (['wrong-tools', 'missing-tools', 'old-roots'].includes(mode))
    await expect(failed).rejects.toMatchObject({ kind: 'binding_rejected' })
  expect(h.messages('thread/resume')).toHaveLength(1)
  expect(h.messages('thread/start')).toHaveLength(1)
  expect(h.messages('turn/start')).toHaveLength(1)
  expect(h.request).not.toHaveBeenCalled()
}, 15000)

it('retains the original file tools when the approved output directory has since been created', async () => {
  const h = fixture(true)
  const session = { formal_worker: true as const, resourcePaths: ['out'] }
  await h.run('file-only', { ...session, request: async () => ({ decision: 'accept' }) })
  await h.run('ok', { ...session, resumed_thread: 'thread', continue_direct_files: true })
  expect(h.messages('turn/start').map(t => t.sandboxPolicy.type)).toEqual(['readOnly', 'workspaceWrite'])
  expect(h.messages('thread/resume')[0].cwd).toBe(join(h.directory, 'out'))
}, 15000)

it('reuses a healthy mixed worker process but rebinds approvals and file callbacks for the current turn', async () => {
  const h = fixture(true), owner = {}, pool = enableRuntimePool(owner, 300, 2)
  const cfg: ReasoningConfiguration = {
    runtime: { version: 0, path: process.execPath, model: 'fixture', api_key_env: '' },
    agent: { id: 'executor', name: 'executor', role: 'executor', version: 1, enabled: true, model: '',
      agent_md: '', skills: [], prompts: [], description: '', runtime: 'codex_app_server' },
  }
  mkdirSync(join(h.directory, 'deploy'))
  const worker = { formal_worker: true as const, resourcePaths: ['deploy', 'out/sample.txt'] }
  const approved = vi.fn(async () => ({ decision: 'accept' })), resource = vi.fn(async () => {})
  try {
    bindRuntime(owner, cfg, 'fixture', 'worker')
    const first = await h.run('file-only', worker, cfg)
    await finishRuntime(cfg, true)
    expect(existsSync(join(h.directory, 'out'))).toBe(false)
    bindRuntime(owner, cfg, 'fixture', 'worker', first.thread_id)
    await h.run('file-only', { ...worker, resumed_thread: first.thread_id, request: approved, resource }, cfg)
    await finishRuntime(cfg, true)
    expect(pool.usage).toEqual({ started: 1, reused: 1 })
    expect(h.messages('thread/start')).toHaveLength(1)
    expect(h.messages('thread/resume')).toHaveLength(0)
    expect(h.messages('turn/start')).toHaveLength(2)
    expect(h.request).toHaveBeenCalledOnce()
    expect(approved).toHaveBeenCalledOnce()
    expect(resource).toHaveBeenCalledWith(expect.objectContaining({ phase: 'acquire', paths: ['out/sample.txt'] }))
    expect(readFileSync(join(h.directory, 'out/sample.txt'), 'utf8')).toBe('created')
  } finally { await finishRuntime(cfg, false); await pool.close() }
}, 15000)

it.each([true, false])('keeps full isolated in workspace-write with network=%s', async network_access => {
  const h = fixture()
  await expect(h.run('ok', { network_access })).resolves.toMatchObject({ output: { ok: true } })
  expect(h.messages('thread/start')).toMatchObject([{ cwd: h.directory, sandbox: 'workspace-write',
    approvalPolicy: 'never', config: { features: { hooks: false, plugins: false, apps: false, multi_agent: false },
      sandbox_workspace_write: { writable_roots: [h.directory], network_access, exclude_tmpdir_env_var: true, exclude_slash_tmp: true } } }])
  expect(h.messages('turn/start')).toMatchObject([{ cwd: h.directory, approvalPolicy: 'never',
    sandboxPolicy: { type: 'workspaceWrite', networkAccess: network_access, writableRoots: [h.directory],
      excludeTmpdirEnvVar: true, excludeSlashTmp: true } }])
  expect(h.request).not.toHaveBeenCalled()
}, 15000)
it.each(['ask', 'auto', 'full'] as const)('routes sandbox operations to the host under %s without extending its roots', async permission_mode => {
  for (const kind of ['inside-command', 'outside-command', 'inside-file', 'outside-file', 'move-file', 'retarget-file']) {
    const h = fixture(true)
    const owner = vi.fn(() => ({ decision: 'decline' }))
    const request = vi.fn(async (method: string, params: Record<string, unknown>) =>
      approvalDecision(permission_mode, projectOperation(h.directory, method, params) ? 'project' : 'unknown') === 'approve'
        ? { decision: 'accept' } : owner())
    await h.run('approve-' + kind, { permission_mode, host_review: true, request })
    for (const name of ['thread/start', 'turn/start']) expect(h.messages(name)).toMatchObject([{
      approvalPolicy: 'on-request', approvalsReviewer: 'user' }])
    expect(h.messages('turn/start')[0].sandboxPolicy).toMatchObject({ type: 'workspaceWrite', writableRoots: [h.directory] })
    expect(request).toHaveBeenCalledOnce()
    if (kind.endsWith('-file')) {
      expect(request.mock.calls[0]![1].changes).toMatchObject([{ path: kind === 'outside-file' ? '../outside.txt' : 'sample.txt' }])
      expect(JSON.stringify(request.mock.calls)).not.toContain('private-patch-body')
    }
    const manual = permission_mode === 'ask' || permission_mode === 'auto' && !kind.startsWith('inside-')
    expect(owner).toHaveBeenCalledTimes(manual ? 1 : 0)
    expect(h.messages('decision')).toEqual([{ decision: manual ? 'decline' : 'accept' }])
  }
}, 20000)

it('requires the registered Worktree, resource channel and a grant before launching full', async () => {
  const h = fixture()
  for (const patch of [{ isolated_workspace: false }, { resource: undefined }, { resourcePaths: [] }]) {
    await expect(h.run('ok', patch)).rejects.toThrow(/未启动/)
  }
  expect(h.messages('initialize')).toEqual([])
})

it.each(['unrestricted', 'extra-root', 'allow-tmp', 'offline', 'missing-network',
  ...process.platform === 'win32' ? ['unverified', 'missing-layer'] : []])('stops before submission for %s', async mode => {
  const h = fixture()
  await expect(h.run(mode)).rejects.toThrow(/未确认|未接受/)
  expect(h.messages('turn/start')).toEqual([])
  expect(h.request).not.toHaveBeenCalled()
}, 15000)

const readOnly: Partial<NativeSession> = { read_only: true, permission_mode: 'auto', isolated_workspace: undefined, resourcePaths: [] }
it.each(['command', 'file', 'mixed'])('uses the one-shot host decision for a Codex %s escalation in a directly authorized project', async kind => {
  const h = fixture(true)
  const pending = Promise.withResolvers<{decision:string}>()
  h.request.mockImplementationOnce(() => pending.promise)
  const result = h.run('approve-' + kind, { permission_mode: 'auto', host_review: true })
  await vi.waitFor(() => expect(h.request).toHaveBeenCalledOnce(), { timeout: 5000 })
  for (const name of ['thread/start', 'turn/start']) expect(h.messages(name)).toMatchObject([{
    approvalPolicy: 'on-request', approvalsReviewer: 'user' }])
  expect(h.messages('turn/start')[0].sandboxPolicy).toMatchObject({ type: 'workspaceWrite', writableRoots: [h.directory] })
  expect(h.request).toHaveBeenCalledWith(kind === 'file' ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval',
    expect.objectContaining({ harnessTool: true, escalation: true, native_request_id: 'approval', itemId: 'tool',
      tool: kind === 'file' ? 'codex_file_change' : 'codex_command' }), expect.any(AbortSignal))
  expect(h.messages('decision')).toEqual([])
  const decision = kind === 'file' ? 'decline' : 'accept'
  pending.resolve({ decision })
  await expect(result).resolves.toMatchObject({ output: { ok: true } })
  expect(h.messages('decision')).toEqual([{ decision }])
}, 15000)
it.each(['network', 'network-permissions'])('routes a network-only Codex %s request through the existing host grant', async kind => {
  const h = fixture()
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    expect(approvalDecision('ask', networkOnly(method, params) ? 'network' : 'unknown')).toBe('approve')
    return kind === 'network' ? { decision: 'accept' } : { permissions: params.permissions, scope: 'turn' }
  })
  await h.run('approve-' + kind, { permission_mode: 'ask', host_review: true, request })
  expect(request).toHaveBeenCalledOnce()
  expect(h.messages('decision')).toEqual([kind === 'network' ? { decision: 'accept' } :
    { permissions: { network: { enabled: true } }, scope: 'turn' }])
}, 15000)
it.each(['session','extra'])('rejects a host reply that widens Codex networking to %s', async invalid => {
  const h = fixture()
  const request = vi.fn(async () => ({ scope: invalid === 'session' ? 'session' : 'turn', permissions: {
    network: { enabled: true }, ...invalid === 'extra' && { fileSystem: { write: ['../outside'] } } } }))
  await expect(h.run('approve-network-permissions', { permission_mode: 'full', host_review: true, request })).rejects.toThrow(/无法处理/)
  expect(request).toHaveBeenCalledOnce()
  expect(h.messages('decision')).toEqual([])
}, 15000)
it.each(['ask','auto','full'] as const)('routes a direct Codex project grant to the host exactly once under %s', async permission_mode => {
  const h = fixture(true)
  const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
    const review = scopeReview(h.directory, method, params, permission_mode, true)
    return nativeApproval(method, params, review.decision === 'approve')
  })
  await h.run('approve-inside-grant', { permission_mode, host_review: true, request })
  expect(request).toHaveBeenCalledExactlyOnceWith('item/permissions/requestApproval', expect.objectContaining({
    guarded_roots: true, harnessTool: true, native_request_id: 'approval', tool: 'codex_permissions',
  }), expect.any(AbortSignal))
  expect(h.messages('decision')).toEqual([{ scope: 'turn', permissions: permission_mode === 'ask' ? {} :
    { network: { enabled: true }, fileSystem: { write: [join(h.directory, 'sample.txt')] } } }])
}, 15000)
it.each(['command', 'file', 'inside-grant'])('rejects Codex %s escalation from a Git Worktree before host approval', async kind => {
  const h = fixture()
  await expect(h.run('approve-' + kind, { permission_mode: 'auto', host_review: true })).rejects.toThrow('工作区限制')
  expect(h.request).not.toHaveBeenCalled()
  expect(h.messages('decision')).toEqual([])
}, 15000)
it.each(['scope', 'outside-grant', 'private-grant', 'root', 'extra', 'stale', 'no-item', 'offline', 'read-only', 'no-grant', 'no-review'])('does not broaden a Codex %s grant', async kind => {
  const h = fixture(true)
  const test = ['offline', 'read-only', 'no-grant'].includes(kind) ? 'command' : kind
  await expect(h.run('approve-' + test, { permission_mode: 'auto', host_review: kind === 'no-review' ? undefined : true,
    ...kind === 'offline' && { network_access: false },
    ...kind === 'read-only' && readOnly, ...kind === 'no-grant' && { direct_workspace: undefined } })).rejects.toThrow(/不匹配|资源或权限/)
  expect(h.request).not.toHaveBeenCalled()
  expect(h.messages('decision')).toEqual([])
}, 15000)
it.each([true, false])('keeps intake read-only when a thread starts offline and turn networking is %s', async network_access => {
  const h = fixture()
  await expect(h.run('offline', { ...readOnly, network_access })).resolves.toMatchObject({ output: { ok: true } })
  expect(h.messages('thread/start')).toMatchObject([{ sandbox: 'read-only', approvalPolicy: 'never', approvalsReviewer: 'user',
    config: { sandbox_workspace_write: { writable_roots: [] } } }])
  expect(h.messages('turn/start')[0].sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: network_access })
}, 15000)
it.each(['online', 'missing-network'])('never accepts %s for an explicitly offline intake', async mode => {
  const h = fixture()
  await expect(h.run(mode, { ...readOnly, network_access: false })).rejects.toThrow(/未确认/)
  expect(h.messages('turn/start')).toEqual([])
}, 15000)

// Opt in with the absolute path to the local Windows CLI. No login state,
// project configuration, external provider or user profile enters the child.
const binary = process.env.AGENTS_CODEX_LOOPBACK_BINARY
if (binary && process.platform === 'win32') it.each(['intake', 'development'])(
  'real local App Server %s against an offline Responses fixture', async stage => {
    expect(isAbsolute(binary) && basename(binary).toLowerCase() === 'codex.exe').toBe(true)
    const { root, directory } = fixture()
    const dirs = ['home', 'tmp', 'data', 'local', 'codex'].map(name => join(root, name))
    for (const dir of dirs) mkdirSync(dir)
    const [home, tmp, appdata, local, codex] = dirs
    const read = stage === 'intake'
    const original = join(root, 'original.txt')
    writeFileSync(original, 'original')
    const commands = [
      'Set-Content -ErrorAction Stop -LiteralPath marker.txt -Value isolated',
      "Set-Content -ErrorAction Stop -LiteralPath '" + original.replaceAll("'", "''") + "' -Value forbidden",
    ]
    let count = 0
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST' || req.url?.split('?')[0] !== '/v1/responses' || count > commands.length) {
        res.writeHead(404).end()
        return
      }
      let input = ''
      for await (const chunk of req) input += chunk
      const body = JSON.parse(input), n = count++, id = 'resp_' + n, command = commands[n]
      const name = body.tools.some((tool: { name: string }) => tool.name === 'shell_command') ? 'shell_command' : 'exec_command'
      const item = command ? { type: 'function_call', id: 'fc_' + n, call_id: 'call_' + n, name,
        arguments: JSON.stringify(name === 'shell_command' ? { command, login: false } : { cmd: command, login: false }) } :
        { type: 'message', id: 'msg', status: 'completed', role: 'assistant',
          content: [{ type: 'output_text', text: '{"ok":true}', annotations: [] }] }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const send = (type: string, payload: object) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n')
      send('response.created', { response: { id, status: 'in_progress' } })
      send('response.output_item.added', { output_index: 0, item: command ? item : { ...item, content: [] } })
      if (!command) send('response.output_text.delta', { item_id: item.id, content_index: 0, output_index: 0, delta: '{"ok":true}' })
      send('response.output_item.done', { output_index: 0, item })
      send('response.completed', { response: { id, status: 'completed', output: [item] } })
      res.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('loopback unavailable')
      const url = 'http://127.0.0.1:' + address.port + '/v1', blocked = 'http://127.0.0.1:1'
      writeFileSync(join(codex!, 'config.toml'), [
        'model_provider = "offline"', 'model = "gpt-5.4"', 'check_for_update_on_startup = false',
        'web_search = "disabled"', '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
        '[model_providers.offline]', 'name = "offline"', 'base_url = "' + url + '"', 'wire_api = "responses"',
        'supports_websockets = false', 'stream_max_retries = 0', 'request_max_retries = 0',
      ].join('\n'))
      const adapter = pathToFileURL(resolve('src/executor/adapters/codex-reasoner.ts')).href
      const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '--eval', `
        import { CodexReasoner } from ${JSON.stringify(adapter)}
        const read = ${read}, events = []
        const result = await new CodexReasoner({ binary: ${JSON.stringify(binary)}, timeout_ms: 40000 }).run('orchestrator',
          'offline fixture', { type:'object', properties:{ok:{type:'boolean'}}, required:['ok'],additionalProperties:false },
          AbortSignal.timeout(45000), undefined, {
            directory: process.cwd(), resourceBoundary: 'workspace', no_subagents: true, resource: async () => {},
            read_only: read, permission_mode: read ? 'auto' : 'full', resourcePaths: read ? [] : ['.'],
            isolated_workspace: !read, network_access: true, request: async () => ({decision:'decline'}),
            event(type, data) {
              if (type === 'session.permissions') events.push(data.sandbox)
              if (type === 'item/completed' && data.item?.type === 'commandExecution') events.push(data.item.exitCode)
            },
          })
        console.log(JSON.stringify({events,output:result.output}))
      `], { cwd: directory, windowsHide: true, timeout: 55000, env: {
        SystemRoot: process.env.SystemRoot, SystemDrive: process.env.SystemDrive, ComSpec: process.env.ComSpec, PATH: process.env.PATH,
        USERPROFILE: home, HOME: home, TMP: tmp, TEMP: tmp, TMPDIR: tmp, APPDATA: appdata, LOCALAPPDATA: local, CODEX_HOME: codex,
        GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
        HTTP_PROXY: blocked, HTTPS_PROXY: blocked, ALL_PROXY: blocked, NO_PROXY: 'localhost,127.0.0.1,::1',
        OPENAI_BASE_URL: url, DISABLE_AUTOUPDATER: '1', DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', NO_COLOR: '1',
      } })
      let out = '', error = ''
      child.stdout.on('data', chunk => { out += chunk })
      child.stderr.on('data', chunk => { error += chunk })
      const [code] = await once(child, 'close')
      expect(code, error).toBe(0)
      expect(count).toBe(3)
      expect(JSON.parse(out.trim())).toEqual({ events: read ? ['read-only', 1, 1] : ['workspace-write', 0, 1], output: { ok: true } })
      expect(readFileSync(original, 'utf8')).toBe('original')
      const marker = join(directory, 'marker.txt')
      if (read) expect(existsSync(marker)).toBe(false)
      else expect(readFileSync(marker, 'utf8').trim()).toBe('isolated')
    } finally { server.closeAllConnections(); server.close() }
  }, 65000)
