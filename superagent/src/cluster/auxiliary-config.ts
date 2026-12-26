import { z } from 'zod'
import { AUXILIARY_FEATURES, MODEL_FAMILIES, TRANSLATION_LANGUAGES, MAX_AUXILIARY_CONCURRENCY, type AuxiliaryFeature, type AuxiliarySettings, type AuxiliaryTarget } from './auxiliary-model.ts'
import type { ClusterSettings } from './configuration.ts'
import { RuntimeIdSchema } from './schema.ts'
import { ClusterError, isApiRuntime } from './model.ts'

const target = z.object({ runtime: RuntimeIdSchema, model: z.string().trim().min(1).max(200) }).strict()
const rule = z.object({ enabled: z.boolean(), source: z.enum(['default', 'master', 'custom']),
  target: target.optional(), reasoning_effort: z.string().trim().max(80) }).strict()
export const SaveAuxiliarySchema = z.object({
  expected_version: z.number().int().nonnegative(), default_model: target.optional(),
  features: z.object({ translation: rule, title: rule, task_memory: rule, project_memory: rule }).strict(),
  target_language: z.enum(TRANSLATION_LANGUAGES), applicable_models: z.array(z.enum(MODEL_FAMILIES)).max(MODEL_FAMILIES.length)
    .refine(values => new Set(values).size === values.length),
  max_concurrency: z.number().int().min(1).max(MAX_AUXILIARY_CONCURRENCY), allow_cloud_fallback: z.boolean(), fallback_model: target.optional(),
}).strict()

export function selectedTarget(settings: ClusterSettings, config: AuxiliarySettings, feature: AuxiliaryFeature): AuxiliaryTarget | undefined {
  const rule = config.features[feature]
  if (!rule.enabled) return
  if (rule.source === 'master') {
    const master = settings.agents().find(item => item.id === 'orchestrator')!
    const runtime = master.runtime
    return { runtime, model: master.model || settings.runtime(runtime).model || settings.cachedCatalog(runtime, '')?.default_model || '' }
  }
  return rule.source === 'default' ? config.default_model : rule.target
}

export function targetError(settings: ClusterSettings, target: AuxiliaryTarget, effort = '') {
  const runtime = settings.runtime(target.runtime)
  const catalog = settings.cachedCatalog(target.runtime, target.model)
  const model = catalog?.models.find(item => item.id === target.model)
  if ((isApiRuntime(target.runtime) || target.runtime === 'dsh') && !target.model) return '请先设置接口的默认模型。'
  if (isApiRuntime(target.runtime) && (!runtime.path || (!runtime.api_key_optional && !settings.providerKey(runtime)))) return '请检查模型接口地址和密钥。'
  if (effort && !model?.reasoning_efforts?.some(item => item.id === effort)) return '当前目录未确认该模型支持所选思考强度，请刷新目录或选择模型默认。'
  if (target.model && catalog?.models.length && !model) return '所选模型不在当前接口目录，请刷新后检查模型。'
}

export function validateTargets(settings: ClusterSettings, config: AuxiliarySettings) {
  if (config.allow_cloud_fallback && !config.fallback_model) throw new ClusterError(400, 'missing_fallback', '允许云端回退时必须明确选择回退接口和模型。')
  for (const target of [config.default_model, config.fallback_model]) if (target) settings.runtime(target.runtime)
  for (const feature of AUXILIARY_FEATURES) {
    const rule = config.features[feature]
    if (!rule.enabled) continue
    const target = selectedTarget(settings, config, feature)
    if (!target && rule.source === 'custom') throw new ClusterError(400, 'missing_model', '请为独立配置的功能指定模型。')
    if (target) {
      settings.runtime(target.runtime)
      if (rule.reasoning_effort) {
        const error = targetError(settings, target, rule.reasoning_effort)
        if (error) throw new ClusterError(400, 'unsupported_effort', error)
      }
    }
  }
}
