/** AGY can read workspace files without an ACP permission request. For a
 * guarded project the CLI workspace must therefore be the isolated rules
 * directory. The project root and attachment parents MUST NOT be added. */
import { existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { NativeSession } from './native-session.ts'
import { ProjectReadLimit } from '../../cluster/investigation-tools.ts'
import { mcpFrame } from './agy-tool-receipts.ts'

const key = (path: string) => resolve(path).toLowerCase()
export function canAskForAgyRead(session: NativeSession) {
  // Windows Conda launches the same local binary and supplies its PID via
  // the per-launch runner. Container paths cannot be checked with host handles.
  if (process.platform !== 'win32' || session.environment?.kind === 'docker' ||
      session.purpose !== 'master_readonly' || !session.read_only || !session.no_subagents ||
      session.permission_mode !== 'ask' || !session.assertWork || session.formal_worker || session.peer_answer) return false
  // Temp areas and preapproved user resources can bypass an outside-workspace
  // prompt. Select the managed route before dispatch in those environments.
  const root = key(session.directory) + sep
  const temporary = [tmpdir(), process.env.TEMP, process.env.TMP, process.env.SystemRoot && join(process.env.SystemRoot, 'Temp')]
  if (temporary.some(folder => folder && root.startsWith(key(folder) + sep))) return false
  const cli = join(process.env.USERPROFILE || homedir(), '.gemini', 'antigravity-cli')
  try {
    if (existsSync(join(cli, 'hooks.json'))) return false
    const path = join(cli, 'settings.json')
    if (!existsSync(path)) return true
    const settings = JSON.parse(readFileSync(path, 'utf8'))
    return !settings.hooks && !settings.permissions?.allow?.length && !settings.dangerouslySkipPermissions
  } catch { return false }
}

type Frame = Record<string, any>
type Call = { args: Record<string, any>; state: 'started' | 'approved' | 'denied' | 'ended'
  limit?: ProjectReadLimit['limit']
  lock?: { close(): void; completed(): void } }
const invalid = (): never => { throw new Error('AGY 原生读取未通过本轮单次授权校验。') }
const terminal = new Set(['completed', 'failed', 'cancelled'])

function matchesLocation(tool: Frame, location: unknown, rendered: boolean) {
  if (typeof location !== 'string') return false
  // AGY 1.6.4 renders both successful and failed Windows results as /C:/... while the
  // actual Path and permission request stay C:\... . Never rewrite the request.
  const path = rendered && /^\/[a-z]:[\\/]/i.test(location) ? location.slice(1) : location
  return isAbsolute(path) && key(path) === key(tool.rawInput.Path)
}

/** Tie each allow_once to the same tool, exact arguments and active turn.
 * Raw paths and bodies stay out of public tool events. */
export function agyPlanningReads(session: NativeSession, signal: AbortSignal) {
  const api = session.investigation_tools
  if (!api?.nativeRead) return
  const approve = api.nativeRead
  const calls = new Map<string, Call>()
  let completedRead = false
  function check(tool: Frame, rendered = false) {
    signal.throwIfAborted()
    session.assertWork?.()
    api!.assertScope?.()
    const args = tool.rawInput
    if (session.investigation_tools !== api || !session.assertWork || tool.name !== 'read_file' ||
        tool.kind !== 'read' || mcpFrame(tool) || typeof tool.toolCallId !== 'string' || !tool.toolCallId.trim() ||
        !args || typeof args !== 'object' || Array.isArray(args) || typeof args.Path !== 'string' || !isAbsolute(args.Path) ||
        Object.keys(args).some(k => !['Path', 'StartLine', 'EndLine'].includes(k)) ||
        tool.args !== undefined && !isDeepStrictEqual(tool.args, args) ||
        tool.locations !== undefined && (!Array.isArray(tool.locations) ||
          tool.locations.some((item: Frame) => !matchesLocation(tool, item?.path, rendered)))) invalid()
    const call = calls.get(tool.toolCallId)
    if (call && (call.state === 'ended' || !isDeepStrictEqual(call.args, args))) invalid()
    return call
  }
  return {
    owns(id: string) { return calls.has(id) },
    pendingRead() { return [...calls.values()].some(call => call.state === 'started' || call.state === 'approved') },
    hasResult() { return completedRead },
    frame(tool: Frame) {
      const done = terminal.has(tool.status)
      let call = check(tool, done && tool.sessionUpdate === 'tool_call_update')
      if (tool.sessionUpdate === 'tool_call') {
        if (done || call || calls.size >= 256) invalid()
        call = { state: 'started', args: tool.rawInput }
        calls.set(tool.toolCallId, call)
      }
      if (!call) return invalid()
      if (!done && !['in_progress', 'pending', 'started'].includes(tool.status)) invalid()
      if (tool.status === 'completed' && (typeof tool.rawOutput !== 'string' || !tool.rawOutput.trim())) invalid()
      if (call.state !== 'approved' && (tool.status === 'completed' ||
          !done && (tool.rawOutput != null || tool.content?.length))) invalid()
      if (done) {
        call.lock?.close()
        if (tool.status === 'completed' && call.lock) {
          call.lock.completed()
          completedRead = true
        }
        call.state = 'ended'
        return call.limit
      }
    },
    permit(tool: Frame) {
      const call = check(tool)
      if (!call || call.state !== 'started') return invalid()
      call.state = 'denied'
      const { Path, StartLine, EndLine } = call.args
      try {
        // Exact archive inputs are already verified and locked by guardInputs.
        if (!session.read_paths?.some(path => path === Path))
          call.lock = approve(Path, StartLine === undefined ? 1 : StartLine, EndLine)
        call.state = 'approved'
        return true
      } catch (error) {
        if (!(error instanceof ProjectReadLimit)) return false
        signal.throwIfAborted()
        session.assertWork!()
        api!.assertScope?.()
        call.limit = error.limit
        return error
      }
    },
    complete() { return [...calls.values()].every(call => call.state === 'ended') },
    close() { for (const call of calls.values()) call.lock?.close() },
  }
}
