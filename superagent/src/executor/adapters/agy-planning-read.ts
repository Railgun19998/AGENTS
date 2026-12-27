/** AGY can read workspace files without an ACP permission request. For a
 * guarded project the CLI workspace must therefore be the isolated rules
 * directory. The project root and attachment parents MUST NOT be added. */
import { existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { NativeSession } from './native-session.ts'
import { AgyProtocolLimit, mcpFrame } from './agy-tool-receipts.ts'

const key = (path: string) => resolve(path).toLowerCase()
type AgyReadScope = Pick<NativeSession, 'directory' | 'environment' | 'read_only' | 'peer_answer' |
  'permission_mode' | 'purpose' | 'no_subagents' | 'formal_worker' | 'delegation_policy'>

export function canAskForAgyRead(session: AgyReadScope & Pick<NativeSession, 'assertWork'>) {
  return !!session.assertWork && canGuardAgyRead(session)
}

/** Static eligibility for reconstructing a binding key. Never grants a read. */
export function canGuardAgyRead(session: AgyReadScope) {
  // Windows Conda launches the same local binary and supplies its PID via
  // the per-launch runner. Container paths cannot be checked with host handles.
  if (process.platform !== 'win32' || session.environment?.kind === 'docker' ||
      !session.read_only || session.peer_answer ||
      session.permission_mode !== undefined && session.permission_mode !== 'ask' && session.permission_mode !== 'auto') return false
  if (session.purpose === 'master_readonly'
    ? !session.no_subagents || session.permission_mode !== 'ask' || session.formal_worker
    : session.formal_worker ? !session.delegation_policy : !session.no_subagents) return false
  // Temp areas and preapproved user resources can bypass an outside-workspace
  // prompt. Leave reading unavailable in those environments.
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
  lock?: { close(): void; completed(output: string, byteOffset?: number): boolean } }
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
  const approve = api?.nativeRead ?? session.agy_read
  const originals = session.read_paths?.slice()
  if (!approve && !(originals?.length && canAskForAgyRead(session))) return
  const calls = new Map<string, Call>()
  function check(tool: Frame, rendered = false) {
    signal.throwIfAborted()
    session.assertWork?.()
    api?.assertScope?.()
    const args = tool.rawInput
    if (session.investigation_tools !== api || (api?.nativeRead ?? session.agy_read) !== approve ||
        !isDeepStrictEqual(session.read_paths, originals) || !canAskForAgyRead(session) || tool.name !== 'read_file' ||
        tool.kind !== 'read' || mcpFrame(tool) || typeof tool.toolCallId !== 'string' || !tool.toolCallId.trim() ||
        !args || typeof args !== 'object' || Array.isArray(args) || typeof args.Path !== 'string' || !isAbsolute(args.Path) ||
        Object.keys(args).some(k => !['Path', 'StartLine', 'EndLine', 'ByteOffset'].includes(k)) ||
        args.ByteOffset !== undefined && (!Number.isSafeInteger(args.ByteOffset) || args.ByteOffset < 0) ||
        args.StartLine !== undefined && (!Number.isSafeInteger(args.StartLine) || args.StartLine < 1) ||
        args.EndLine !== undefined && (!Number.isSafeInteger(args.EndLine) || args.EndLine < (args.StartLine ?? 1)) ||
        tool.args !== undefined && !isDeepStrictEqual(tool.args, args) ||
        tool.locations !== undefined && (!Array.isArray(tool.locations) ||
          tool.locations.some((item: Frame) => !matchesLocation(tool, item?.path, rendered)))) invalid()
    const call = calls.get(tool.toolCallId)
    if (call && (call.state === 'ended' || !isDeepStrictEqual(call.args, args))) invalid()
    return call
  }
  return {
    owns(id: string) { return calls.has(id) },
    frame(tool: Frame) {
      const done = terminal.has(tool.status)
      let call = check(tool, done && tool.sessionUpdate === 'tool_call_update')
      if (tool.sessionUpdate === 'tool_call') {
        if (done || call) invalid()
        if (calls.size >= 256) throw new AgyProtocolLimit('read_file')
        call = { state: 'started', args: tool.rawInput }
        calls.set(tool.toolCallId, call)
      }
      if (!call) return invalid()
      if (!done && !['in_progress', 'pending', 'started'].includes(tool.status)) invalid()
      if (tool.status === 'completed' && (typeof tool.rawOutput !== 'string' || !tool.rawOutput.trim())) invalid()
      if (call.state !== 'approved' && (tool.status === 'completed' ||
          !done && (tool.rawOutput != null || tool.content?.length))) invalid()
      if (done) {
        call.state = 'ended'
        try {
          if (tool.status === 'completed' && call.lock) return call.lock.completed(tool.rawOutput, call.args.ByteOffset)
        } finally { call.lock?.close(); call.lock = undefined }
      }
    },
    permit(tool: Frame) {
      const call = check(tool)
      if (!call || call.state !== 'started') return invalid()
      call.state = 'denied'
      const { Path, StartLine, EndLine } = call.args
      try {
        // Exact archive inputs are already verified and locked by guardInputs.
        if (!originals?.includes(Path)) {
          if (!approve || process.env.CLUSTER_INVESTIGATION_TOOLS === '0') return false
          call.lock = approve(Path, StartLine ?? 1, EndLine)
        }
        signal.throwIfAborted()
        session.assertWork!()
        api?.assertScope?.()
        call.state = 'approved'
        return true
      } catch {
        call.lock?.close()
        call.lock = undefined
        return false
      }
    },
    complete() { return [...calls.values()].every(call => call.state === 'ended') },
    close() { for (const call of calls.values()) call.lock?.close() },
  }
}
