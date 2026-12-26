/** Routing is frozen per background job. Only the original path constructs a master invocation. */
import type { Reasoner, ReasoningResult } from '../executor/adapters/codex-reasoner.ts'
import type { Store } from '../app/store.ts'
import { auxiliaryService, type AuxiliaryRoute } from './auxiliary.ts'
import type { ClusterSettings } from './configuration.ts'
import type { ReasoningConfiguration } from './configuration-model.ts'
import { digest } from './engine.ts'
import { MemoryFailure } from './memory-call.ts'
import type { RuntimeId } from './model.ts'
import { redactValue } from './redaction.ts'
import type { ProviderUsage } from './usage-model.ts'

export interface AuxiliaryMemory {
  service: ReturnType<typeof auxiliaryService>
  route: AuxiliaryRoute
  secrets: () => string[]
}
export interface MemoryRoutes {
  original: () => { reasoner: Reasoner; configuration: ReasoningConfiguration }
  task?: AuxiliaryMemory
  project?: AuxiliaryMemory
  available?: (stage: 'task' | 'project', now: number) => boolean
}

/** Reuse quota snapshots only. A local route must never consult an unrelated account. */
export function memoryRoutes(store: Store, settings: ClusterSettings, masterReasoner: (runtime: RuntimeId) => Reasoner): MemoryRoutes {
  const service = auxiliaryService(store, settings)
  const master = settings.agents().find(agent => agent.id === 'orchestrator')!
  let secrets: string[] | undefined
  const low = (runtime: RuntimeId, now: number) => store.keys('cluster-memory-quota:').some(key => {
    const reading = store.get<ProviderUsage>(key)
    return reading?.runtimes.includes(runtime) && reading.limits.some(limit =>
      limit.remaining_percent < 25 && (!limit.resets_at || Date.parse(limit.resets_at) > now))
  })
  const model = (route?: AuxiliaryRoute) => {
    if (!route) return
    // Each resolve returns a fresh snapshot. Never spill a failed local request into a depleted account.
    if (route.fallback && low(route.fallback.runtime, Date.now())) delete route.fallback
    return { service, route, secrets: () => secrets ??= settings.providerSecrets() }
  }
  const routes: MemoryRoutes = {
    original: () => ({ reasoner: masterReasoner(master.runtime), configuration: settings.reasoning(master) }),
    task: model(service.resolve('task_memory')),
    project: model(service.resolve('project_memory')),
    available(stage, now) {
      const route = routes[stage]?.route
      if (route && !service.available(route)) return false
      return !low(route?.runtime ?? master.runtime, now)
    },
  }
  return routes
}

export function memoryData(model: AuxiliaryMemory, data: unknown) {
  // The shared redactor's display limits must not silently discard records or citations.
  return redactValue(data, { secrets: model.secrets(), maxLength: Number.MAX_SAFE_INTEGER, maxArrayItems: Number.MAX_SAFE_INTEGER })
}

export interface MemoryResult extends ReasoningResult {
  runtime: RuntimeId
  model: string
  configuration_hash: string
  auxiliary?: true
}

export function originalMemoryResult(configuration: ReasoningConfiguration, response: ReasoningResult): MemoryResult {
  return { ...response, runtime: configuration.agent.runtime, model: configuration.agent.model || configuration.runtime.model,
    configuration_hash: digest(configuration) }
}

/** Structural and source validation run inside the metered call. Reject unexpected fields before redaction. */
export async function callAuxiliaryMemory(model: AuxiliaryMemory, request: {
  scope: string; input: string; instruction: string; schema: object; signal: AbortSignal
  valid: () => boolean; onRetry: () => void; validate: (value: unknown) => unknown
}): Promise<MemoryResult> {
  if (model.route.error) throw new MemoryFailure('辅助模型配置不可用，请检查辅助模型设置')
  if (!model.service.fits(model.route, request)) throw new MemoryFailure('单条记录加上提示词与输出预留超过模型可用容量')
  return model.service.run(model.route, { ...request, validate: (text, actual) => {
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch { throw new MemoryFailure('模型未返回有效 JSON') }
    const output = request.validate(memoryData(model, request.validate(parsed)))
    return { output, runtime: actual.runtime, model: actual.model, auxiliary: true as const,
      configuration_hash: digest(actual), thread_id: '', turn_id: '' }
  } })
}
