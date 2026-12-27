/** The native DSH pwsh plugin owns scheduling, execution, rendering and cancellation.
 * Only the host-approved command may reach its read-only Windows ACL runner. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { CommandScopeError, type ReadonlyCommand } from '../../cluster/investigation-tools.ts'
import type { NativeSession } from './native-session.ts'

const denied = 'DSH 只读命令未获准或授权已失效，未交付结果。'
const approved = new AsyncLocalStorage<{ powershell: string; rg?: string[]; directory: string; check(): void; used: boolean }>()
const cli = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const base = createRequire(cli.resolve('@deepseek-ai/dsh-base/package.json'))
const runner = () => createRequire(base.resolve('@deepseek-ai/dsh-sandbox-local')).resolve('@deepseek-ai/dsh-sandbox-windows-acl/runner')
export const dshSystemShell = () => join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe')
function checkRipgrep(script: string, argv?: string[]) {
  const rg = createRequire(base.resolve('@deepseek-ai/dsh-tool-fs-search/package.json'))('@vscode/ripgrep').rgPath
  if (!Array.isArray(argv) || argv[0] !== rg || argv[1] !== '--no-config' || argv[2] !== '--no-follow' ||
    argv[3] !== '--color=never' || !['--files', '--with-filename'].includes(argv[4]!) ||
    script !== '& ' + argv.map(value => "'" + value.replaceAll("'", "''") + "'").join(' ')) throw new Error(denied)
}
export function dshRgVector(lease: ReadonlyCommand) {
  if (!lease.powershell.startsWith('& ')) return
  const argv = [lease.executable, ...lease.args]
  checkRipgrep(lease.powershell, argv)
  return argv
}

export function dshCommandAvailable(session?: NativeSession) {
  return !!(process.platform === 'win32' && process.env.SystemRoot && session?.readonly_commands &&
    session.purpose === 'master_readonly' && session.no_subagents && !session.formal_worker && !session.peer_answer &&
    session.read_only && session.permission_mode === 'ask' && (!session.environment || session.environment.kind === 'local') &&
    (session.investigation_tools?.command || session.investigation_tools?.commandAsync))
}

// DSH 0.2.1-alpha.2 adds two .NET statements that ConstrainedLanguage forbids.
// Match the entire shipped invocation and drop only that fixed preamble. Never
// evaluate a model string, or accept a changed runner, shell, mode or directory.
const preamble = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); '
export function dshCommandSpawn(spec: any) {
  const call = approved.getStore()
  if (!call) return
  call.check()
  const prefix = [process.execPath, runner(), '--workspace', call.directory, '--temp', tmpdir(), '--mode', 'read-only', '--']
  const shell = [dshSystemShell(), '-NoLogo', '-NoProfile', '-NonInteractive', '-Command']
  if (call.used || spec.cwd !== call.directory || spec.stdio?.stdin !== 'ignore' ||
    !isDeepStrictEqual(spec.argv, [...prefix, ...shell, preamble + call.powershell])) throw new Error(denied)
  // With the ACL runner PowerShell 5 may discard a grandchild's stdout even
  // when it returns 0. Keep the same ACL runner and pass the approved rg vector
  // directly. It must describe the exact same command as the signed-off script.
  if (call.rg || call.powershell.startsWith('& ')) checkRipgrep(call.powershell, call.rg)
  call.used = true
  const system = join(process.env.SystemRoot!, 'System32')
  // The official local provider overlays inherited variables. Tombstones remove
  // credentials, module search paths, proxies and executable startup settings.
  const env = { ...Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])),
    SystemRoot: process.env.SystemRoot, windir: process.env.SystemRoot, PATH: system,
    PSModulePath: join(system, 'WindowsPowerShell/v1.0/Modules'), TEMP: tmpdir(), TMP: tmpdir(), NO_COLOR: '1' }
  return { ...spec, argv: [...prefix, ...(call.rg ?? [...shell, call.powershell])], env,
    stdio: { stdin: 'ignore', stdout: { maxBytes: 32768 }, stderr: { maxBytes: 32768 } } }
}

type Input = { description: string; command: string }
function valid(value: unknown): value is Input {
  const args = value as Input
  return !!args && typeof args === 'object' && !Array.isArray(args) &&
    Object.keys(args).every(name => name === 'command' || name === 'description') &&
    typeof args.description === 'string' && !!args.description.trim() && args.description.length <= 1000 &&
    typeof args.command === 'string' && !!args.command.trim() && args.command.length <= 32767
}

export async function applyDshCommand(ctx: Context, session: NativeSession, plugin: any, signal: AbortSignal, closed: () => boolean) {
  const policy = session.investigation_tools
  const permit = policy?.command ?? policy?.commandAsync
  if (!permit || !dshCommandAvailable(session)) throw new Error(denied)
  ctx.on('tools/pre-execute', async (exec, next) => exec.name !== 'pwsh' || valid(exec.arguments)
    ? next() : { kind: 'deny' as const, reason: denied })
  // Retain DSH's actual tool implementation. Restrict registration itself so
  // the native Agent cannot see escalation, workdir, background or stdin.
  const view = new Proxy(ctx, {
    get(target, key) {
      if (key !== 'tools') return Reflect.get(target, key)
      return { register(tool: any) {
        if (tool.name !== 'pwsh') throw new Error(denied)
        const { command, description } = tool.parameters.properties
        ctx.tools.register({ ...tool, description: 'Run one authorized read-only PowerShell query in the current project, in the foreground.',
          parameters: { ...tool.parameters, properties: { description, command }, additionalProperties: false },
          async execute(input: unknown, exec: any) {
            const check = () => {
              signal.throwIfAborted()
              exec.signal.throwIfAborted()
              session.assertWork?.()
              policy?.assertScope?.()
              if (closed() || session.investigation_tools !== policy || !dshCommandAvailable(session) ||
                (policy?.command ?? policy?.commandAsync) !== permit) throw new Error(denied)
            }
            try {
              check()
              if (!valid(input)) throw new Error(denied)
              const lease = await permit(input.command)
              try {
                check()
                const rg = 'executable' in lease ? dshRgVector(lease) : lease.rg
                const call = { powershell: lease.powershell, rg, directory: session.directory, check, used: false }
                const result = await approved.run(call, () => tool.execute({ description: input.description, command: call.powershell }, exec))
                check()
                if (!call.used || result?.kind !== 'foreground' || result.cwd !== call.directory ||
                  result.sandbox?.mode !== 'read-only' || result.sandbox.denied || result.stderr?.text ||
                  rg && result.exitCode === 0 && !result.stdout?.text) throw new Error(denied)
                return result
              } finally { await lease.close() }
            } catch (error) {
              if (exec.signal.aborted || signal.aborted) throw new Error('DSH 只读命令已取消或超时，未确认输出。')
              if (error instanceof CommandScopeError) throw new CommandScopeError(error.code)
              throw new Error(denied)
            }
          },
        })
      } }
    },
  })
  await plugin.apply(view, { enableRunInBackground: false, promoteOnTimeout: false })
  if (!ctx.tools.get('pwsh')) throw new Error('DSH 未提供原生只读命令。')
}
