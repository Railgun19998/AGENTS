/** Confine the complete native CLI, including its shell children, to a leased writable directory. */
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { lstatSync, realpathSync } from 'node:fs'
import { canonical, fileObjectId } from '../../cluster/file-storage.ts'
import { projectFileScope } from '../../cluster/file-handoff.ts'
import { workspaceRoot } from '../../cluster/workspace-files.ts'
import { assertCommandWorkspace } from './resource-tools.ts'
import { spawnEnvironment } from './environment-process.ts'
import { executionGit, spawnWithGitGuard } from './worktree-runtime.ts'
import type { NativeSession } from './native-session.ts'

function aclRunner() {
  const cli = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
  const base = createRequire(cli.resolve('@deepseek-ai/dsh-base/package.json'))
  return createRequire(base.resolve('@deepseek-ai/dsh-sandbox-local')).resolve('@deepseek-ai/dsh-sandbox-windows-acl/runner')
}

// The ACP logger needs a writable path. The ACL runner supplies a fresh private
// TEMP only inside the restricted process. Forward startup evidence on the
// existing stderr pipe and stop observing the file before any model output.
const acp = `
const fs = require('node:fs'), path = require('node:path')
const [binary, ...args] = process.argv.slice(1)
const log = path.join(require('node:os').tmpdir(), 'acp-' + require('node:crypto').randomUUID() + '.log')
const child = require('node:child_process').spawn(binary, [...args, '--log-file', log], {stdio:'inherit', windowsHide:true})
let offset = 0
function flush() {
  try {
    const stat = fs.lstatSync(log)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 262144) return clearInterval(timer)
    if (stat.size <= offset) return
    const chunk = fs.readFileSync(log).subarray(offset)
    offset += chunk.length
    if (chunk.includes('ACP Request received: session/prompt')) return clearInterval(timer)
    process.stderr.write(chunk)
  } catch {}
}
const timer = setInterval(flush, 20)
child.once('error', () => { clearInterval(timer); process.exitCode = 127 })
child.once('close', code => { clearInterval(timer); flush(); process.exitCode = code ?? 127 })
`

/** A verifier must have an existing, single private scratch leaf. It never gets the review tree. */
export function commandGrant(session: NativeSession) {
  const paths = session.resourcePaths
  if (!session.isolated_workspace && !session.direct_workspace || paths?.length !== 1) return
  const path = paths[0]!
  if (path === '.' || session.formal_worker && /^\.agents-verify\/[a-z0-9_-]+$/i.test(path)) return path
  if (session.direct_workspace && lstatSync(projectFileScope(session.directory, path), { throwIfNoEntry: false })?.isDirectory()) return path
}

/** A file or a new directory never implicitly grants its parent. */
export async function nativeWorkspace(session: NativeSession, signal: AbortSignal, runtime: 'AGY' | 'Claude') {
  const refused = () => new Error(runtime + ' 原生命令需要已授权的单个可写目录、Windows 本机或 Conda 环境和工具联网权限，未启动。')
  const root = session.directory, grant = session.resource, active = session.assertWork
  const direct = session.direct_workspace
  const relative = commandGrant(session)
  const check = () => {
    signal.throwIfAborted()
    if (process.platform !== 'win32' || !session.isolated_workspace && !direct || session.direct_workspace !== direct ||
        session.resourceBoundary !== 'workspace' ||
        !grant || grant !== session.resource || !active || active !== session.assertWork || root !== session.directory ||
        !session.network_access || session.read_only || session.environment?.kind === 'docker' || session.peer_answer ||
        session.purpose || session.investigation_tools || !relative || commandGrant(session) !== relative) throw refused()
    active()
  }
  check()
  const id = fileObjectId(root), runner = aclRunner(), git = executionGit(session)
  const writable = resolve(root, relative!), allowedId = fileObjectId(writable)
  const validate = () => {
    check()
    if (workspaceRoot(root) !== canonical(resolve(root)) || fileObjectId(root) !== id ||
        projectFileScope(root, relative!) !== canonical(writable) || workspaceRoot(writable) !== canonical(writable) ||
        fileObjectId(writable) !== allowedId) throw refused()
  }
  validate()
  await assertCommandWorkspace({ ...session, directory: writable }, validate)
  return {
    identity: ['windows-acl', runtime, runner, root, id, writable, allowedId, ...direct ? ['direct'] : [], ...git ? [git.id] : []],
    instructions: direct ? '在原项目中执行，改动立即生效。文件工具和命令只能写入 ' + JSON.stringify(writable) + '。'
      : relative === '.' ? '原生文件和命令仅在本轮 Git 工作树内执行。禁止修改工作树外的文件或 Git 管理信息。'
      : '验收工作树只读。命令和文件工具只能写入验收临时目录 ' + JSON.stringify(writable) + '。',
    validate,
    spawn(binary: string, args: string[], env: NodeJS.ProcessEnv) {
      validate()
      if (!isAbsolute(binary) || !isAbsolute(runner)) throw refused()
      const command = realpathSync.native(binary)
      const argv = runtime === 'AGY' ? [process.execPath, '-e', acp, '--', command, ...args] : [command, ...args]
      const environment = { ...env }
      for (const key of Object.keys(environment)) if (/^(NODE_OPTIONS|NODE_PATH|NODE_COMPILE_CACHE)$/i.test(key)) delete environment[key]
      if (session.host_tools?.definitions.length) {
        const bypass = [environment.NO_PROXY, environment.no_proxy, '127.0.0.1'].filter(Boolean).join(',')
        environment.NO_PROXY = environment.no_proxy = bypass
      }
      // No raw fallback. The runner creates a per-invocation TEMP, applies a
      // restricted token and passes the existing ACP/stream-json pipes through.
      return spawnWithGitGuard(git, environment, env => spawnEnvironment(process.execPath,
        [runner, '--workspace', writable, '--temp', tmpdir(), '--mode', 'workspace-write', '--', ...argv],
        { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env }, session.environment))
    },
  }
}
