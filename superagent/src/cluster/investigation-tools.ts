/** Only the host owns callbacks. Adapters serialize definitions, never the scope or the receipt ledger. */
import { createHash } from 'node:crypto'
import type { ReasoningConfiguration } from './configuration-model.ts'

export const projectFileActions = ['project_list', 'project_find', 'project_search', 'project_read'] as const
export const projectFileOperation = (name: string) => projectFileActions.some(action => name === action)

/** A rejected action is an authorization or argument error. Never turn it into a second submission. */
export function rejectedProjectAction(output: unknown) {
  const body = output && typeof output === 'object' && 'response' in output ? output.response : output
  return !!body && typeof body === 'object' && 'action' in body && typeof body.action === 'string' && (projectFileOperation(body.action) || body.action === 'project_snapshot')
}

export function toolFreePurpose(config?: ReasoningConfiguration) {
  return !!config?.auxiliary_instruction || ['diagnostic', 'preflight_failure', 'self_check', 'meeting_plan', 'memory',
    'project_memory', 'permission_review', 'format_correction'].includes(config?.prompt_purpose ?? '')
}

export function commandPurpose(config?: ReasoningConfiguration) {
  return !toolFreePurpose(config) && ['plan', 'task_message', 'meeting', 'consultation'].includes(config?.prompt_purpose ?? '')
}

export type InvestigationCapability = true | readonly string[]
/** The only command preflight errors that can cross a runtime boundary. */
export class CommandScopeError extends Error {
  constructor(readonly code: 'too_broad' | 'no_targets') {
    super(code === 'too_broad' ? '只读命令的安全预检或参数长度超限，请缩小目录或文件匹配范围。未执行该命令。'
      : '没有可授权的匹配文本，未执行命令，不能据此判断整个目录为空。')
  }
}
/** A command approval carries no output. Its owner closes it at the matching native terminal event. */
export interface ReadonlyCommand {
  transport?: 'utf16-codes'
  executable: string
  args: string[]
  powershell: string
  close(): void
}
/** Single live native read only. Neither method crosses a provider boundary. */
export interface NativeReadReview {
  readonly reason?: import('./read-approval.ts').ReadApprovalScope['reason']
  readonly path: string
  readonly first: number
  readonly last?: number
  validate(): boolean
  approve(): boolean
}
export interface InvestigationTools {
  readonly command?: (command: string) => ReadonlyCommand
  /** A live Codex turn can ask its owner to approve one literal Get-Content target. */
  readonly reviewCommand?: (command: string, signal: AbortSignal) => Promise<ReadonlyCommand>
  readonly commandAsync?: (command: string) => Promise<{ powershell: string; rg?: string[]; close(): Promise<void> }>
  readonly identity: string
  readonly definitions: { name: string; description: string; parameters: Record<string, unknown> }[]
  /** Pre-execution approval, never serialized or inherited by a child. */
  readonly nativeRead?: (absolute: string, first: number, last?: number, review?: true | 'auto' | 'full') => {
    readonly review?: NativeReadReview
    close(): void
    completed(output: string, byteOffset?: number): boolean
  }
  readonly dsh?: {
    check(absolute: string): void | Promise<void>
    pin(absolute: string, purpose?: 'read', signal?: AbortSignal,
      window?: { offset?: number; limit?: number }): { close(): void } | Promise<{ close(): void | Promise<void> }>
  }
  readonly dsh_tools?: readonly string[]
  readonly claude?: {
    tools: readonly string[]
    check(absolute: string): void
    pin(absolute: string, purpose?: 'read'): { close(): void }
    pinRead?(absolute: string, signal: AbortSignal, first?: number, last?: number): Promise<{ validate(): boolean; close(): void }>
  }
  assertScope?(): void
  validate?(name: string, args: unknown): boolean
  execute(name: string, args: unknown, owner?: string): Promise<Record<string, unknown>>
  /** Only complete parent-visible results for rebuilding cold inputs in this logical turn. */
  receipts?(): readonly { action: string; result: Record<string, unknown> }[]
  /** A positive model response after receipt, not a tool-start notification. */
  confirm?(owner: string): void
  /** Same authorized project, independent delivery state, no snapshots or network. */
  child(): InvestigationTools
}

// Bind the declaration to the implementing entry point. An injected/replaced run method must
// declare its own transport support, even when the selected provider and profile are unchanged.
const transports = new WeakMap<object, InvestigationCapability>()
export function markInvestigation(run: object, supported: InvestigationCapability = true) { transports.set(run, supported) }
export function investigationCapability(run: object) { return transports.get(run) }

/** Exact, operator-configured runtime + model pairs only. Never learn a downgrade from an API error. */
export function noFunctionModel(config?: ReasoningConfiguration) {
  const list = process.env.CLUSTER_NO_FUNCTION_MODELS
  if (!list || !config) return false
  let models: unknown
  try { models = JSON.parse(list) } catch { /* reject below */ }
  if (!Array.isArray(models) || !models.every(name => typeof name === 'string'))
    throw new Error('CLUSTER_NO_FUNCTION_MODELS 必须是由运行时与模型标识组成的 JSON 数组。')
  return models.includes(config.agent.runtime + ':' + (config.agent.model || config.runtime.model))
}

/** Keep a bounded text-model window. Non-project operations keep their own accounting. */
export class FileActionWindow {
  private readonly seen = new Set<string>()
  private stalled = 0
  private readonly started = Date.now()
  count = 0
  record(rows: unknown[], request: { action: string }, result: Record<string, unknown>, input: unknown = request) {
    const row = { request, result }
    if (projectFileOperation(request.action)) {
      const { next_cursor: _cursor, ...page } = result
      const key = createHash('sha256').update(JSON.stringify([input, page])).digest('hex')
      this.stalled = this.seen.has(key) ? this.stalled + 1 : 0
      this.seen.add(key)
      if (this.stalled >= 4) throw new Error('项目查询重复且无新进展，已停止。未返回的范围尚未核实。')
      if (Date.now() - this.started > 30 * 60_000)
        throw new Error('项目调查超过本轮时限，最后一次请求及后续范围未交付。')
      const pages = rows.filter(item => projectFileOperation((item as typeof row).request.action))
      if (pages.length >= 4) rows.splice(rows.indexOf(pages[0]), 1)
    }
    rows.push(row)
    this.count++
  }
}
