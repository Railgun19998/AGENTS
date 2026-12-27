/** Only the host owns callbacks. Adapters serialize definitions, never the scope or the receipt ledger. */
import type { ReasoningConfiguration } from './configuration-model.ts'

/** Only these host-computed limits may be reported as a recoverable project read failure. */
const readLimits = {
  calls: '规划只读探查次数超过上限，已用完本轮读取预算。',
  lines: '本次原生读取超过 200 行限制。',
  bytes: '本轮项目读取的字节预算不足。',
  result: '本轮项目读取的剩余字符预算不足，未读取本段。',
}
/** Identifies a host-enforced read limit for the scoped final-answer path. */
export class ProjectReadLimit extends Error {
  constructor(readonly limit: keyof typeof readLimits) { super(readLimits[limit]) }
}

export type InvestigationCapability = true | readonly string[]
export interface InvestigationTools {
  readonly identity: string
  readonly definitions: { name: string; description: string; parameters: Record<string, unknown> }[]
  /** Pre-execution approval, never serialized or inherited by a child. */
  readonly nativeRead?: (absolute: string, first: number, last?: number) => { close(): void; completed(): void }
  assertScope?(): void
  validate?(name: string, args: unknown): boolean
  execute(name: string, args: unknown, owner?: string): Promise<Record<string, unknown>>
  /** Only complete parent-visible results for rebuilding cold inputs in this logical turn. */
  receipts?(): readonly { action: string; result: Record<string, unknown> }[]
  /** A positive model response after receipt, not a tool-start notification. */
  confirm?(owner: string): void
  /** Same project and quotas, independent delivery state, no snapshots or network. */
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
