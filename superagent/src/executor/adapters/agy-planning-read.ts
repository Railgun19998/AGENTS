/** AGY can read workspace files without an ACP permission request. For a
 * guarded project the CLI workspace must therefore be the isolated rules
 * directory. The project root and attachment parents MUST NOT be added. */
import { existsSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { NativeSession } from './native-session.ts'
import { AgyProtocolLimit, mcpFrame } from './agy-tool-receipts.ts'
import { agyReadSlice } from './agy-read-evidence.ts'
import { ProbeDenied } from '../../cluster/planning-read-error.ts'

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
  denial?: ProbeDenied; outcome?: 'completed' | 'failed' | 'cancelled'; verified?: boolean; partial?: boolean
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
  let firstDenial: ProbeDenied | undefined
  // Freeze membership on the first refusal. Later requests cannot join the
  // batch or retry a denied path under a different call ID.
  let siblings: Set<string> | undefined
  const refusedPaths = new Set<string>()
  function live() {
    signal.throwIfAborted()
    try { session.assertWork?.(); api?.assertScope?.() }
    catch (error) { throw error instanceof ProbeDenied ? error : new ProbeDenied('authorization') }
  }
  function assertScope() {
    live()
    if (session.investigation_tools !== api || (api?.nativeRead ?? session.agy_read) !== approve ||
        !isDeepStrictEqual(session.read_paths, originals) || !canAskForAgyRead(session)) throw new ProbeDenied('authorization')
  }
  function check(tool: Frame, rendered = false) {
    assertScope()
    const args = tool.rawInput
    if (tool.name !== 'read_file' ||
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
  function independent(id: string) {
    const call = calls.get(id)
    return !!siblings?.has(id) && call?.state === 'started' && !refusedPaths.has(key(call.args.Path)) &&
      !originals?.includes(call.args.Path)
  }
  return {
    owns(id: string) { return calls.has(id) },
    denial(id: string) { return calls.get(id)?.denial },
    independent,
    pendingSiblings() {
      if (siblings) for (const id of siblings) {
        if (independent(id) || calls.get(id)?.state === 'approved') return true
      }
      return false
    },
    assertScope,
    // A cancelled sibling is not evidence. Require an actual failed receipt
    // for the refused file and at least one verified read in this invocation.
    canFinishPlan() {
      const all = [...calls.values()]
      return !!api?.nativeRead && firstDenial?.reason === 'sensitive' &&
        all.some(c => c.verified) && all.every(c => {
          if (c.state !== 'ended') return false
          if (c.denial === firstDenial) return c.outcome === 'failed'
          if (c.denial && c.denial.reason !== 'cancelled') return false
          return c.outcome === 'completed' ? c.verified === true : c.outcome === 'failed' || c.outcome === 'cancelled'
        })
    },
    summary() {
      if (!firstDenial) return
      const all = [...calls.values()]
      const refused = all.filter(c => c.denial && c.denial.reason !== 'cancelled').length
      const hostCancelled = all.filter(c => c.denial?.reason === 'cancelled').length
      const nativeCancelled = all.filter(c => !c.denial && c.outcome === 'cancelled').length
      const cancelled = hostCancelled + nativeCancelled
      const completed = all.filter(c => c.verified).length
      const partial = all.filter(c => c.partial).length
      const unverified = all.filter(c => c.outcome === 'completed' && !c.verified).length
      const missing = all.filter(c => c.denial?.reason === 'missing').length
      const sensitive = all.filter(c => c.denial?.reason === 'sensitive').length
      const failed = all.length - completed - refused - cancelled
      const details = [partial && '其中仅核验部分内容 ' + partial + ' 次', missing && '文件缺失 ' + missing + ' 次',
        sensitive && '敏感内容被拦截 ' + sensitive + ' 次', hostCancelled && '宿主取消 ' + hostCancelled + ' 次',
        nativeCancelled && 'AGY 自行取消 ' + nativeCancelled + ' 次', unverified && '未核验 ' + unverified + ' 次'].filter(Boolean)
      const text = '原生读取共 ' + all.length + ' 次，完成 ' + completed + ' 次，拒绝 ' + refused +
        ' 次，同轮取消 ' + cancelled + ' 次' + (failed ? '，另有 ' + failed + ' 次失败或无法确认' : '') + '。'
      const scope = ['核验通过 ' + completed + ' 次', ...details, failed > unverified && '失败 ' + (failed - unverified) + ' 次'].filter(Boolean).join('，') + '。'
      const isolated = !!siblings && refused === missing + sensitive && !hostCancelled &&
        all.every(c => c.state === 'ended' && (!c.denial || c.outcome === 'failed'))
      return { first: firstDenial, text: text + (details.length ? details.join('，') + '。' : ''), scope,
        isolated, canAnalyze: isolated && completed > 0 && !failed }
    },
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
        call.outcome = tool.status
        try {
          if (tool.status === 'completed' && call.lock) {
            call.verified = call.lock.completed(tool.rawOutput, call.args.ByteOffset)
            call.partial = call.verified && !!agyReadSlice(tool.rawOutput)
            return call.verified
          }
        } finally { call.lock?.close(); call.lock = undefined }
      }
    },
    permit(tool: Frame, mode: 'once' | 'unavailable' | 'cancelled' = 'once') {
      const call = check(tool)
      if (!call || call.state !== 'started') return invalid()
      call.state = 'denied'
      const { Path, StartLine, EndLine } = call.args
      try {
        if (mode === 'cancelled') throw new ProbeDenied('cancelled')
        if (mode === 'unavailable') throw new ProbeDenied('authorization')
        // Exact archive inputs are already verified and locked by guardInputs.
        if (!originals?.includes(Path)) {
          if (!approve || process.env.CLUSTER_INVESTIGATION_TOOLS === '0') throw new ProbeDenied('authorization')
          call.lock = approve(Path, StartLine ?? 1, EndLine)
        }
        live()
        call.state = 'approved'
        return true
      } catch (error) {
        call.lock?.close()
        call.lock = undefined
        call.denial = error instanceof ProbeDenied ? error : new ProbeDenied('unknown')
        if (api?.nativeRead && session.purpose === 'master_readonly' &&
            (call.denial.reason === 'sensitive' || call.denial.reason === 'missing')) {
          if (!firstDenial) siblings = new Set(calls.keys())
          refusedPaths.add(key(Path))
        } else if (mode !== 'cancelled') siblings = undefined
        firstDenial ??= call.denial
        return false
      }
    },
    complete() { return [...calls.values()].every(call => call.state === 'ended') },
    close() { for (const call of calls.values()) call.lock?.close() },
  }
}
