/** Only the host owns callbacks. Adapters serialize definitions, never the scope or the receipt ledger. */
import type { ReasoningConfiguration } from './configuration-model.ts'

export type InvestigationCapability = true | readonly string[]
export interface InvestigationTools {
  readonly identity: string
  readonly definitions: { name: string; description: string; parameters: Record<string, unknown> }[]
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
