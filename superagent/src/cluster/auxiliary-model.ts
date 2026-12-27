/** Public configuration contains model references only. No credentials or endpoints. */
import type { RuntimeId } from './model.ts'

export const AUXILIARY_FEATURES = ['translation', 'title', 'task_memory', 'project_memory'] as const
export type AuxiliaryFeature = typeof AUXILIARY_FEATURES[number]
export const AUXILIARY_LABELS: Record<AuxiliaryFeature, string> = {
  translation: '思考摘要翻译', title: '会话标题生成', task_memory: '任务记忆整理', project_memory: '项目记忆整理',
}
export const MAX_AUXILIARY_CONCURRENCY = 16
export const MODEL_FAMILIES = ['gemini', 'codex', 'claude', 'deepseek', 'other'] as const
export type ModelFamily = typeof MODEL_FAMILIES[number]
export const TRANSLATION_LANGUAGES = ['简体中文', '繁體中文', '日本語', '한국어'] as const
export interface AuxiliaryTarget { runtime: RuntimeId; model: string }
export interface AuxiliaryRule {
  enabled: boolean
  source: 'default' | 'master' | 'custom'
  target?: AuxiliaryTarget
  reasoning_effort: string
}
export interface AuxiliarySettings {
  version: number
  default_model?: AuxiliaryTarget
  features: Record<AuxiliaryFeature, AuxiliaryRule>
  target_language: string
  /** Legacy field retained for existing clients and persisted settings. Only AGY emits eligible summaries. */
  applicable_models: ModelFamily[]
  max_concurrency: number
  allow_cloud_fallback: boolean
  fallback_model?: AuxiliaryTarget
  warnings?: string[]
}
export type SaveAuxiliary = Omit<AuxiliarySettings, 'version' | 'warnings'> & { expected_version: number }
export function defaultAuxiliary(): AuxiliarySettings {
  const rule = (): AuxiliaryRule => ({ enabled: true, source: 'default', reasoning_effort: '' })
  return { version: 0, features: { translation: rule(), title: rule(), task_memory: rule(), project_memory: rule() },
    target_language: '简体中文', applicable_models: ['gemini'], max_concurrency: 2, allow_cloud_fallback: false }
}
export interface AuxiliaryUsage extends AuxiliaryTarget {
  feature: AuxiliaryFeature; label: string
  calls: number; successes: number; failures: number; duration_ms: number; cache_hits: number
  input_tokens: number | null; output_tokens: number | null; cached_input_tokens: number | null
  unreported_calls: number; unreported_cache_calls?: number
}
