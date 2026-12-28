/** Owner configuration mutations use the existing Store transaction, version checks and durable command receipts. */
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { dirname, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { residencyKey, runtimePool, runtimeResidency } from './runtime-pool.ts'
import { record, family } from '../kv.ts'
import type { CollaborationSettings } from './collaboration-limits.ts'
import { collaborationDispatchers, collaborationKey, CollaborationSettingsSchema, readCollaborationSettings } from './collaboration-settings.ts'
import type { Store } from '../app/store.ts'
import { digest } from './engine.ts'
import { ClusterError, ROLES, RUNTIME_PROFILES, isApiRuntime, isLocalRuntime, type RuntimeId, type RuntimeProfile, type CommandIdentity } from './model.ts'
import { ROLE_DESCRIPTIONS, ROLE_NAMES, type AgentProfile, type ClusterConfiguration, type RuntimeConfiguration,
  type ConnectionCheck, type ReasoningConfiguration, type HarnessSettings, type RuntimeResidency } from './configuration-model.ts'
import { CodexReasoner } from '../executor/adapters/codex-reasoner.ts'
import { AgyReasoner } from '../executor/adapters/agy-reasoner.ts'
import { ProviderReasoner, providerModels } from '../executor/adapters/provider-reasoner.ts'
import { DEFAULT_PROXY, runtimeEnvironment } from './network.ts'
import { runtimeEntry } from './runtime-entry.ts'
import { defaultAuxiliary, type AuxiliarySettings } from './auxiliary-model.ts'
import { SaveAuxiliarySchema, validateTargets } from './auxiliary-config.ts'
import { RuntimeSecrets } from './runtime-secrets.ts'
import { bundledSkills } from '../app/skill-files.ts'
import { InstallSkillSchema } from './skills.ts'
import type { SkillLibrary, ProjectSkill } from './configuration-model.ts'
import type { AgentModels, RuntimeModels, RuntimeCatalog, ServiceTier } from './configuration-model.ts'
import { runtimeModels } from './runtime-models.ts'
import { AgentRoleSchema, RuntimeIdSchema } from './schema.ts'
import { PermissionModeSchema } from './workflow-permissions.ts'
import { defaultAgentMd, masterAgentMd, LEGACY_DESCRIPTIONS, workerAgentMd, PLANNER_DEFAULT_INSTRUCTIONS } from './agent-defaults.ts'
import { DshReasoner } from '../executor/adapters/dsh-reasoner.ts'
import { runtimeUsage, type UsageSource } from './runtime-usage.ts'
import { claudeCredentialRevision, failedUsage, readWithRetry } from './usage-refresh.ts'
import type { ProviderUsage } from './usage-model.ts'
import { runtimeAccount, type RuntimeAccount } from './runtime-account.ts'
import { meteredReasoner } from './token-usage.ts'
import { avatarKey } from './avatars.ts'

const key = record<ClusterConfiguration>('cluster-configuration')
// Agent settings participate in approval fingerprints. Auxiliary switches must not invalidate them.
const auxiliaryKey = record<AuxiliarySettings>('cluster-auxiliary-settings')
const catalogSnapshots = record<Record<string, { until: number; data: RuntimeModels; scope?: string }>>('cluster-model-catalog-cache')
const accountSnapshots = record<Record<string, { path: string; data: RuntimeAccount }>>('cluster-runtime-account-cache')
const CATALOG_CACHE_MS = 24 * 60 * 60 * 1000
const receipts = family<{ hash: string; result: unknown }, [string, string]>('cluster-configuration-command:', (...parts) => JSON.stringify(parts))
const version = z.number().int().nonnegative()
const text = (max: number) => z.string().trim().max(max)
const serviceTier = z.enum(['', 'default', 'priority']).optional()
const attachment = z.object({ id: text(100).min(1), name: text(120).min(1), content: z.string().max(16000) }).strict()
const attachments = z.array(attachment).max(32).refine(items => new Set(items.map(item => item.id)).size === items.length, '条目 ID 不能重复')
export const AgentSchema = z.object({ name: text(120).min(1), description: text(1000), role: AgentRoleSchema, runtime: RuntimeIdSchema,
  model: text(200), enabled: z.boolean(), agent_md: z.string().max(32000), skills: attachments, prompts: attachments,
  skill_ids: z.array(text(100).min(1)).max(32).refine(ids => new Set(ids).size === ids.length, 'Skill 不能重复启用').optional(),
  reasoning_effort: text(80).optional(), service_tier: serviceTier,
  chat_replies: z.object({ success: text(500).min(1), failure: text(500).min(1) }).strict().optional(),
  chat_dispatch: text(500).min(1).optional() }).strict()
  .refine(fields => !fields.service_tier || fields.runtime === 'codex_app_server', { path: ['service_tier'], message: '仅 Codex 接入支持速度设置。' })
export const SaveAgentSchema = AgentSchema.safeExtend({ expected_version: version })
export const SaveRuntimeSchema = z.object({ expected_version: version, path: text(2048), model: text(200),
  label: text(120).min(1).optional(),
  api_key_env: z.string().trim().regex(/^(?:[A-Za-z_][A-Za-z0-9_]{0,127})?$/, '请填写环境变量名，不能填写密钥本身'),
  api_key: text(4096).regex(/^[A-Za-z0-9._~+/=-]*$/, 'API Key 格式无效，请仅粘贴密钥内容。').optional() }).strict()
export const CreateLocalRuntimeSchema = z.object({ label: text(120).min(1), path: text(2048).min(1), model: text(200) }).strict()
const localKeyName = (id: RuntimeId) => `AGENTS_${id.toUpperCase().replaceAll('-', '_')}_KEY`
function validateEndpoint(path: string) {
  let url: URL
  try { url = new URL(path) } catch { throw new ClusterError(400, 'invalid_endpoint', '请输入有效的模型 API 基础地址。') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new ClusterError(400, 'invalid_endpoint', 'API 地址须使用 HTTP(S)，且不能包含凭据、查询参数或片段。')
}
export const ProfileVersionSchema = z.object({ expected_version: version }).strict()
const SaveResidencySchema = z.object({ expected_version: version, idle_seconds: z.number().int().min(0).max(86400),
  idle_limit: z.number().int().min(0).max(64) }).strict()
export const SaveAgentModelSchema = ProfileVersionSchema.extend({ model: text(200), reasoning_effort: text(80).optional(), service_tier: serviceTier })
export const SaveHarnessSchema = z.object({ expected_version: version, permission_mode: PermissionModeSchema.optional(), lan_port: z.number().int().min(1024).max(65535), proxy: z.object({ mode: z.enum(['environment', 'direct', 'manual']),
  url: text(2048), no_proxy: text(2000) }).strict() }).strict().superRefine(({ proxy }, ctx) => {
  if (proxy.mode !== 'manual' && !proxy.url) return
  try {
    const url = new URL(proxy.url)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error()
  } catch { ctx.addIssue({ code: 'custom', path: ['proxy', 'url'], message: '请填写 HTTP(S) 代理地址和端口，不能包含凭据、路径或查询参数。' }) }
})
const execute = promisify(execFile)

function checkFastMode(model: string, catalog?: RuntimeModels) {
  if (catalog?.models.find(item => item.id === model)?.fast_mode !== true)
    throw new ClusterError(400, 'fast_mode_unavailable', '未确认当前模型支持 Codex 快速模式，请在 Agents 设置中更新模型列表后重试。')
}

/** Reads defaults without writes, and applies owner edits atomically with durable idempotency receipts. */
export class ClusterSettings {
  private readonly probes = new Map<string, { hash: string; promise: Promise<RuntimeConfiguration> }>()
  private readonly secrets: RuntimeSecrets
  private readonly modelCatalogs = new Map<string, { until: number; result: Promise<RuntimeModels> }>()
  private readonly usageCache = new Map<string, { scope: string; until: number; result: Promise<ProviderUsage>; last?: ProviderUsage }>()
  private readonly accountCache = new Map<string, { path: string; pending: boolean; result: Promise<RuntimeAccount> }>()
  constructor(private readonly store: Store, secretsFile?: string) {
    this.secrets = new RuntimeSecrets(secretsFile ?? join(dirname(String(store.db.prepare('PRAGMA database_list').get()!.file)), '.env.local'))
  }
  read(): ClusterConfiguration {
    const settings: ClusterConfiguration = this.store.get(key) ?? { runtimes: {}, agents: ROLES.map(role => {
      const fields = { role, name: ROLE_NAMES[role]!, description: ROLE_DESCRIPTIONS[role]!, runtime: 'codex_app_server' as const, model: '' }
      return { ...fields, id: role, version: 0, enabled: true, agent_md: defaultAgentMd(fields), skills: [], prompts: [] }
    }) }
    // A meeting participant is never a candidate for a work item, even with a custom role of the same name.
    if (!settings.agents.some(agent => agent.id === 'planner')) {
      const master = settings.agents.find(agent => agent.id === 'orchestrator')!
      settings.agents.splice(1, 0, { id: 'planner', role: 'planner', name: '规划', version: 0, enabled: true,
        runtime: master.runtime, model: master.model, skills: [], prompts: [],
        description: '与用户和总控讨论需求、技术路线、里程碑和验收标准。',
        agent_md: PLANNER_DEFAULT_INSTRUCTIONS })
    }
    return { ...settings, agents: settings.agents.map(agent => ({ ...agent,
      description: Object.hasOwn(LEGACY_DESCRIPTIONS, agent.role) && LEGACY_DESCRIPTIONS[agent.role]!.includes(agent.description) ? ROLE_DESCRIPTIONS[agent.role]! : agent.description,
      agent_md: agent.role === 'orchestrator' ? masterAgentMd(agent, settings.runtimes[agent.runtime]?.model)
        : workerAgentMd(agent, settings.runtimes[agent.runtime]?.model) })) }
  }
  agents(): AgentProfile[] { return this.read().agents.filter(agent => agent.id !== 'planner') }
  private agent(id: string): AgentProfile {
    const agent = this.read().agents.find(agent => agent.id === id)
    if (!agent) throw new ClusterError(404, 'agent_not_found', '该 Agent 已被删除。')
    return agent
  }
  private catalog(agent: AgentProfile, fresh = false, cachedOnly = false): Promise<RuntimeModels> {
    const runtime = this.runtime(agent.runtime), proxy = this.harness().proxy
    const scope = digest({ runtime: agent.runtime, configuration: runtime, proxy })
    const key = digest({ runtime: agent.runtime, configuration: runtime, proxy, ...agent.runtime === 'antigravity_cli' ? { model: agent.model } : {} })
    let cached = this.modelCatalogs.get(key)
    if (!cached) {
      const snapshots = this.store.get(catalogSnapshots) ?? {}
      const saved = snapshots[key] ?? (cachedOnly && !fresh ? Object.values(snapshots).reverse().find(entry => entry.scope === scope) : undefined)
      if (saved) { cached = { until: saved.until, result: Promise.resolve(saved.data) }; this.modelCatalogs.set(key, cached) }
    }
    if (cached && (cached.until === Infinity || !fresh && (cachedOnly || cached.until > Date.now()))) return cached.result
    if (cachedOnly && !fresh) throw new Error('请手动读取模型目录。')
    const result = isApiRuntime(agent.runtime) ? providerModels(runtime, isLocalRuntime(agent.runtime) ? { ...DEFAULT_PROXY, mode: 'direct' } : proxy, this.providerKey(runtime))
      : agent.runtime === 'antigravity_cli' ? runtimeModels(agent.runtime, runtime, proxy, agent.model) : runtimeModels(agent.runtime, runtime, proxy)
    // Keep independent runtime/configuration entries and share even slow in-flight reads.
    this.modelCatalogs.delete(key)
    if (this.modelCatalogs.size >= 32) this.modelCatalogs.delete(this.modelCatalogs.keys().next().value!)
    const entry = { until: Infinity, result }
    this.modelCatalogs.set(key, entry)
    void result.then(data => {
      if (this.modelCatalogs.get(key) !== entry) return
      entry.until = Date.now() + CATALOG_CACHE_MS
      const snapshots = this.store.get(catalogSnapshots) ?? {}
      delete snapshots[key]
      if (Object.keys(snapshots).length >= 32) delete snapshots[Object.keys(snapshots)[0]!]
      snapshots[key] = { until: entry.until, data, scope }
      this.store.set(catalogSnapshots, snapshots)
    }, () => {
      if (this.modelCatalogs.get(key) !== entry) return
      if (cached) this.modelCatalogs.set(key, cached)
      else this.modelCatalogs.delete(key)
    })
    return result
  }
  /** Query the form's runtime without saving or mutating any Agent. */
  async runtimeCatalog(id: string, fresh = false, selectedModel = ''): Promise<RuntimeCatalog> {
    const runtime = RuntimeIdSchema.parse(id), configuration = this.runtime(runtime)
    const model = text(200).parse(selectedModel)
    const base = { runtime, default_model: configuration.model, models: [] }
    if (!isApiRuntime(runtime) && !['codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh'].includes(runtime))
      return { ...base, status: 'unsupported', detail: '该运行时尚未提供模型目录。' }
    try {
      const catalog = await this.catalog({ runtime, model } as AgentProfile, fresh, true)
      return { ...catalog, runtime, default_model: configuration.model || catalog.default_model, status: 'available',
        detail: catalog.models.length ? '目录来自当前接入；选择用于后续调用。' : '当前接入返回了空模型列表。' }
    } catch {
      return { ...base, status: 'unavailable', detail: fresh ? '模型目录读取失败，请检查当前接入、登录和网络后重试。' : '尚无模型目录缓存，请在 Agents 设置中更新模型列表。' }
    }
  }
  async agentModels(id: string, fresh = false): Promise<AgentModels> {
    const agent = this.agent(id), runtime = this.runtime(agent.runtime)
    const base: Omit<AgentModels, 'status' | 'detail'> = { agent_id: id, version: agent.version, runtime: agent.runtime, configured_model: agent.model,
      ...agent.runtime === 'codex_app_server' ? { configured_service_tier: agent.service_tier ?? '' } : {},
      current_model: agent.model || runtime.model, default_model: runtime.model, configured_reasoning_effort: agent.reasoning_effort || '', models: [] }
    if (!isApiRuntime(agent.runtime) && !['codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh'].includes(agent.runtime))
      return { ...base, status: 'unsupported', detail: '该运行时尚未接入模型列表，请在 Agents 中配置。' }
    try {
      const catalog = await this.catalog(agent, fresh, true)
      if (!catalog.models.length) throw new Error('CLI 未返回可选模型。')
      const defaultModel = runtime.model || catalog.default_model
      return { ...base, ...catalog, default_model: defaultModel, current_model: agent.model || defaultModel,
        status: 'available', detail: '按当前接入返回的列表选择；保存后用于该 Agent 的后续调用。' }
    } catch { return { ...base, status: 'unavailable', detail: !fresh ? '尚无模型目录缓存，请在 Agents 设置中更新模型列表。' : isApiRuntime(agent.runtime) ? '无法读取 API 模型列表，请检查接入地址、登录和网络后重试。' : '无法读取 CLI 模型列表，请检查接入路径、登录和网络后重试。' } }
  }
  async saveAgentModel(id: string, input: unknown, identity: CommandIdentity): Promise<AgentProfile> {
    const { expected_version, model, reasoning_effort, service_tier } = SaveAgentModelSchema.parse(input)
    const hash = digest({ operation: `agent-model:${id}`, input }), previous = this.previous(identity, hash)
    if (previous !== undefined) return previous as AgentProfile
    const agent = this.agent(id), runtime = this.runtime(agent.runtime), harness = this.harness()
    this.check(agent.version, expected_version)
    const effort = reasoning_effort ?? (model === agent.model ? agent.reasoning_effort : '')
    const tier: ServiceTier = service_tier ?? (model === agent.model ? agent.service_tier ?? '' : '')
    if (tier && agent.runtime !== 'codex_app_server') throw new ClusterError(400, 'service_tier_unsupported', '仅 Codex 接入支持速度设置。')
    if (!isApiRuntime(agent.runtime) && !['codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh'].includes(agent.runtime)) throw new ClusterError(400, 'models_unsupported', '该运行时尚未接入模型列表。')
    // Leaving Fast must still work after a catalog or entitlement disappears.
    const resetSpeedOnly = agent.runtime === 'codex_app_server' && service_tier !== undefined && tier !== 'priority'
      && model === agent.model && (effort ?? '') === (agent.reasoning_effort ?? '')
    if (!resetSpeedOnly) {
      let catalog: RuntimeModels
      try {
        catalog = isApiRuntime(agent.runtime) && !effort ? { models: [], default_model: runtime.model } : await this.catalog({ ...agent, model }, false, true)
        if (!isApiRuntime(agent.runtime) && !catalog.models.length) throw new Error('CLI 未返回可选模型。')
      } catch { throw new ClusterError(503, 'models_unavailable', '模型目录不可用，请先在 Agents 设置中更新模型列表。') }
      const effective = model || runtime.model || catalog.default_model
      if (isApiRuntime(agent.runtime) && !effective) throw new ClusterError(400, 'model_required', '请填写模型 ID，或先配置接入项的默认模型。')
      if (!isApiRuntime(agent.runtime) && effective && !catalog.models.some(item => item.id === effective)) throw new ClusterError(400, 'model_unavailable', '所选模型不在当前 CLI 的可选列表中，请刷新后重新选择。')
      this.checkReasoningEffort(effective, effort, catalog)
      if (service_tier === 'priority') checkFastMode(effective, catalog)
    }
    return this.change(`agent-model:${id}`, input, identity, settings => {
      const current = this.agent(id)
      this.check(current.version, expected_version)
      if (digest(this.runtime(current.runtime)) !== digest(runtime) || digest(this.harness()) !== digest(harness))
        throw new ClusterError(409, 'version_conflict', '运行时配置已变化，请刷新模型列表后重试。')
      const result = { ...current, model, reasoning_effort: effort || '', version: current.version + 1 }
      if (current.runtime === 'codex_app_server') result.service_tier = tier
      settings.agents = settings.agents.map(item => item.id === id ? result : item)
      return result
    })
  }
  skills(): SkillLibrary {
    return this.store.get(key)?.skill_library ?? { version: 0, items: Object.values(bundledSkills).map(skill => ({
      id: skill.name, name: skill.name, description: skill.description, content: skill.content, version: 0 })) }
  }
  installSkill(input: unknown, identity: CommandIdentity): ProjectSkill {
    const { expected_version, ...fields } = InstallSkillSchema.parse(input)
    return this.change('install-skill', input, identity, settings => {
      const library = this.skills()
      this.check(library.version, expected_version)
      if (library.items.some(skill => skill.name.toLowerCase() === fields.name.toLowerCase()))
        throw new ClusterError(409, 'skill_exists', '同名 Skill 已安装，请先卸载或更换名称。')
      if (library.items.length >= 128) throw new ClusterError(400, 'skill_limit', '项目最多安装 128 个 Skill。')
      const skill = { ...fields, id: randomUUID(), version: 1 }
      settings.skill_library = { version: library.version + 1, items: [...library.items, skill] }
      return skill
    })
  }
  uninstallSkill(id: string, input: unknown, identity: CommandIdentity): { deleted: string } {
    const { expected_version } = ProfileVersionSchema.parse(input)
    return this.change(`uninstall-skill:${id}`, input, identity, settings => {
      const library = this.skills()
      this.check(library.version, expected_version)
      if (!library.items.some(skill => skill.id === id)) throw new ClusterError(404, 'skill_not_found', '该 Skill 已被卸载。')
      settings.skill_library = { version: library.version + 1, items: library.items.filter(skill => skill.id !== id) }
      settings.agents = settings.agents.map(agent => agent.skill_ids?.includes(id)
        ? { ...agent, version: agent.version + 1, skill_ids: agent.skill_ids.filter(skillId => skillId !== id) } : agent)
      return { deleted: id }
    })
  }
  /** Resolve shared definitions at request/approval time; saved execution snapshots keep their approved text. */
  resolveAgentSkills(agent: AgentProfile): AgentProfile {
    const items = agent.skill_ids?.length ? this.skills().items : []
    return { ...agent, skills: [...agent.skills, ...(agent.skill_ids ?? []).flatMap(id => {
      const skill = items.find(item => item.id === id)
      return skill ? [{ id: skill.id, name: skill.name, content: skill.content }] : []
    })] }
  }
  runtime(id: string): RuntimeConfiguration {
    const runtime = RuntimeIdSchema.parse(id)
    // Agent defaults are derived only when reading agents. Resolve other settings directly and freshly.
    const saved = this.store.get(key)?.runtimes[runtime]
    if (isLocalRuntime(runtime)) {
      if (!saved && runtime !== 'local_api') throw new ClusterError(404, 'runtime_not_found', '该本地模型接口不存在。')
      const configuration = saved ?? { version: 0, path: 'http://127.0.0.1:11434/v1', model: '', api_key_env: localKeyName(runtime), label: '本地模型' }
      return { ...configuration, api_key_env: localKeyName(runtime), api_key_optional: true, api_key_saved: !!this.secrets.read(localKeyName(runtime)) }
    }
    const configuration = saved ?? (runtime === 'provider_api'
      ? { version: 0, path: 'https://api.deepseek.com', model: 'deepseek-flash', api_key_env: 'DEEPSEEK_API_KEY' }
      : { version: 0, path: '', model: '', api_key_env: '' })
    if (runtime !== 'provider_api') return configuration
    const last_check = configuration.last_check?.detail === 'API 已接通，模型列表与所选模型检查通过；推理和业务工具适配尚未接入。'
      ? { ...configuration.last_check, status: 'available' as const, detail: '历史检查仅验证认证与模型目录；请重新检查连接以验证实际文本调用。' } : configuration.last_check
    return { ...configuration, ...last_check ? { last_check } : {}, api_key_saved: !!this.secrets.read(configuration.api_key_env || 'DEEPSEEK_API_KEY') }
  }
  profiles(): RuntimeProfile[] {
    const additional = Object.keys(this.store.get(key)?.runtimes ?? {}).filter(id => isLocalRuntime(id) && id !== 'local_api').map(id => ({
      ...RUNTIME_PROFILES.find(profile => profile.id === 'local_api')!, id: id as RuntimeId,
    }))
    return [...RUNTIME_PROFILES, ...additional].map(profile => {
      const configuration = this.runtime(profile.id), entry = runtimeEntry(profile.id, configuration.path)
      return { ...profile, label: isLocalRuntime(profile.id) ? configuration.label || '本地模型' : profile.label, configuration, entry, status: profile.status === 'integrated' && !entry.available ? 'not_installed' : profile.status }
    })
  }
  createLocalRuntime(input: unknown, identity: CommandIdentity): RuntimeProfile {
    const fields = CreateLocalRuntimeSchema.parse(input)
    validateEndpoint(fields.path)
    return this.change('local-runtime:new', input, identity, settings => {
      if (Object.keys(settings.runtimes).filter(id => isLocalRuntime(id) && id !== 'local_api').length >= 31)
        throw new ClusterError(400, 'runtime_limit', '最多配置 32 个本地模型接口。')
      const id = `local_api_${randomUUID()}` as const
      const configuration = settings.runtimes[id] = { ...fields, version: 1, api_key_env: localKeyName(id), api_key_optional: true }
      return { ...RUNTIME_PROFILES.find(profile => profile.id === 'local_api')!, id, label: fields.label, configuration,
        entry: runtimeEntry(id, fields.path) }
    })
  }
  /** Include every configured API key when sanitizing host diagnostics and memory. */
  providerSecrets(): string[] {
    const ids = new Set<RuntimeId>(['provider_api', 'dsh', 'local_api', ...Object.keys(this.store.get(key)?.runtimes ?? {}).filter(isLocalRuntime)])
    return [...new Set([...ids].map(id => this.providerKey(this.runtime(id))).filter((key): key is string => !!key))]
  }
  account(id: string, fresh = false): Promise<RuntimeAccount> {
    const runtime = z.enum(['codex_app_server', 'claude_cli', 'antigravity_cli']).parse(id), configuration = this.runtime(runtime), proxy = this.harness().proxy
    // Identity belongs to the saved CLI entry, independently of quota windows and proxy changes.
    const path = runtimeEntry(runtime, configuration.path).path, cached = this.accountCache.get(runtime)
    if (cached?.path === path && (cached.pending || !fresh)) return cached.result
    const saved = this.store.get(accountSnapshots)?.[runtime], previous = saved?.path === path ? saved.data : undefined
    if (!fresh && previous) return Promise.resolve(previous)
    const result = Promise.resolve().then(() => runtimeAccount(runtime, configuration.path, proxy)).then(data => {
      const incomplete = runtime === 'antigravity_cli' && data.status === 'available' && !data.email && previous?.email
      const next = previous?.status === 'available' && (['unavailable', 'unsupported'].includes(data.status) || incomplete)
        ? { ...previous, refresh_error: { detail: data.detail, checked_at: data.checked_at } } : data
      // Definite logout/missing-entry results replace the identity; transient failures retain it with its original timestamp.
      if (this.accountCache.get(runtime) === entry && runtimeEntry(runtime, this.runtime(runtime).path).path === path
        && ['available', 'logged_out', 'not_installed'].includes(next.status))
        this.store.set(accountSnapshots, { ...this.store.get(accountSnapshots), [runtime]: { path, data: next } })
      return next
    })
    const entry = { path, pending: true, result }
    this.accountCache.set(runtime, entry)
    void result.then(() => { entry.pending = false }, () => { if (this.accountCache.get(runtime) === entry) this.accountCache.delete(runtime) })
    return result
  }
  async usage(_fresh = false): Promise<ProviderUsage[]> {
    const agents = this.read().agents.filter(agent => agent.enabled), proxy = this.harness().proxy
    // Stock agents use Codex before any setup. Discovering a CLI alone also only adds it to the details.
    const configured = new Set(agents.filter(agent => agent.version > 0 || agent.model.trim()).map(agent => agent.runtime))
    const groups: { row: ProviderUsage; source?: UsageSource }[] = []
    const add = (id: string, label: string, runtime: RuntimeId, source?: UsageSource) => {
      const previous = groups.find(group => group.row.id === id)
      const models = [...new Set([this.runtime(runtime).model, ...agents.filter(agent => agent.runtime === runtime).map(agent => agent.model)].filter(Boolean))]
      if (previous) { previous.row.runtimes.push(runtime); previous.row.models = [...new Set([...previous.row.models, ...models])]; return }
      groups.push({ source, row: { id, label, runtimes: [runtime], models, kind: source?.type === 'deepseek' || runtime === 'provider_api' || runtime === 'dsh' ? 'balance' : 'quota',
        status: 'unsupported', source: '', detail: '', checked_at: '', limits: [], balances: [] } })
    }
    for (const id of ['codex_app_server', 'claude_cli', 'antigravity_cli'] as const) {
      const configuration = this.runtime(id), entry = runtimeEntry(id, configuration.path)
      if (!entry.available && !configuration.version && !agents.some(agent => agent.runtime === id)) continue
      if (configuration.path || configuration.model || entry.source === 'environment') configured.add(id)
      add(id === 'codex_app_server' ? 'codex' : id === 'claude_cli' ? 'claude' : 'antigravity',
        id === 'codex_app_server' ? 'OpenAI · Codex' : id === 'claude_cli' ? 'Anthropic · Claude' : 'Google · Antigravity', id,
        { type: id === 'codex_app_server' ? 'codex' : id === 'claude_cli' ? 'claude' : 'agy', path: entry.path })
    }
    const api = this.runtime('provider_api'), apiKey = this.providerKey(api)
    if (apiKey || api.version && (api.path || api.model)) configured.add('provider_api')
    let deepseek = false, host = '模型 API'
    try { const url = new URL(api.path); host = url.hostname; deepseek = url.origin === 'https://api.deepseek.com' && ['/', '/v1', '/v1/'].includes(url.pathname) } catch { /* An invalid saved address stays visible as unsupported. */ }
    if (apiKey || api.version || agents.some(agent => agent.runtime === 'provider_api'))
      add(deepseek ? 'deepseek' : 'provider_api', deepseek ? 'DeepSeek' : host, 'provider_api', deepseek ? { type: 'deepseek', path: api.path, key: apiKey } : undefined)
    const dsh = this.runtime('dsh'), dshKey = this.providerKey(dsh)
    if (dsh.model || dshKey) configured.add('dsh')
    if (dsh.model || agents.some(agent => agent.runtime === 'dsh'))
      add(deepseek && apiKey === dshKey ? 'deepseek' : 'deepseek_dsh', 'DeepSeek · DSH', 'dsh', { type: 'deepseek', path: 'https://api.deepseek.com', key: dshKey })
    const accounts = this.store.get(accountSnapshots)
    for (const id of this.usageCache.keys()) if (!groups.some(group => group.row.id === id && group.source)) this.usageCache.delete(id)
    const readings = await Promise.all(groups.map(({ row, source }) => {
      if (!source) return { ...row, detail: '该 API 未提供已接入的余额查询接口，请在提供商控制台查看。' }
      // Keep at most one scope per provider. Never recover a previous account by provider id alone.
      const account = accounts?.[row.runtimes[0]!]
      const identity = account?.path === source.path ? account.data : undefined
      const scope = digest({ row, source, proxy, login: identity && [identity.status, identity.email, identity.auth_method, identity.plan],
        credentials: source.type === 'claude' ? claudeCredentialRevision() : undefined })
      const cached = this.usageCache.get(row.id)
      // Manual refresh also observes the five-minute cooldown, including failures and in-flight reads.
      if (cached?.scope === scope && cached.until > Date.now()) return cached.result
      const last = cached?.scope === scope ? cached.last : undefined
      const read = () => runtimeUsage(source, proxy)
      // AGY retries its two native commands independently.
      const result = (source.type === 'agy' ? read() : readWithRetry(row.id, read)).then(
        reading => ({ ...row, ...reading, status: 'available' as const, checked_at: new Date().toISOString() }),
        error => failedUsage(row, error, last))
      const entry = { scope, until: Infinity, result, last }
      this.usageCache.set(row.id, entry)
      void result.then(reading => {
        if (this.usageCache.get(row.id) !== entry) return
        entry.until = Date.now() + 300000
        if (reading.status !== 'stale') entry.last = reading.status === 'available' ? reading : undefined
        if (reading.status === 'available') this.store.set('cluster-memory-quota:' + row.id, reading)
      })
      return result
    }))
    return readings.map(row => ({ ...row, configured: row.runtimes.some(id => configured.has(id)) }))
  }
  auxiliary(): AuxiliarySettings { return this.store.get(auxiliaryKey) ?? defaultAuxiliary() }
  /** No network access. A changed endpoint invalidates the old snapshot. */
  cachedCatalog(id: RuntimeId, model: string): RuntimeModels | undefined {
    const configuration = this.runtime(id), proxy = this.harness().proxy
    const scope = digest({ runtime: id, configuration, proxy })
    const snapshots = this.store.get(catalogSnapshots) ?? {}
    return (snapshots[id === 'antigravity_cli' ? digest({ runtime: id, configuration, proxy, model }) : scope]
      ?? Object.values(snapshots).reverse().find(entry => entry.scope === scope))?.data
  }
  saveAuxiliary(input: unknown, identity: CommandIdentity): AuxiliarySettings {
    const { expected_version, ...fields } = SaveAuxiliarySchema.parse(input)
    return this.store.atomic(() => {
      const hash = digest({ operation: 'auxiliary', input }), previous = this.previous(identity, hash)
      if (previous !== undefined) return previous as AuxiliarySettings
      this.check(this.auxiliary().version, expected_version)
      const config = { version: expected_version + 1, ...fields }
      validateTargets(this, config)
      this.store.set(auxiliaryKey, config)
      this.store.set(receipts(identity.actor, identity.idempotency_key), { hash, result: config })
      return config
    })
  }
  collaboration() { return readCollaborationSettings(this.store.db) }
  saveCollaboration(input: unknown, identity: CommandIdentity): CollaborationSettings {
    if (identity.actor !== 'local-owner') throw new ClusterError(403, 'not_owner', '只有本机所有者可以修改内部设置。')
    const fields = CollaborationSettingsSchema.parse(input)
    return this.store.atomic(() => {
      const hash = digest({ operation: 'collaboration', input: fields }), previous = this.previous(identity, hash)
      if (previous !== undefined) return previous as CollaborationSettings
      this.check(this.collaboration().version, fields.version)
      const config = { ...fields, version: fields.version + 1 }
      this.store.set(collaborationKey, config)
      this.store.set(receipts(identity.actor, identity.idempotency_key), { hash, result: config })
      this.store.afterCommit(() => collaborationDispatchers.get(this.store)?.refresh())
      return config
    })
  }
  residency() { return runtimeResidency(this.store) }
  saveResidency(input: unknown, identity: CommandIdentity): RuntimeResidency {
    const { expected_version, ...fields } = SaveResidencySchema.parse(input)
    // Keep this preference separate from agent profiles and their approval fingerprints.
    return this.store.atomic(() => {
      const hash = digest({ operation: 'residency', input }), previous = this.previous(identity, hash)
      if (previous !== undefined) return previous as RuntimeResidency
      this.check(this.residency().version, expected_version)
      const config: RuntimeResidency = { version: expected_version + 1, source: 'settings', ...fields }
      this.store.set(residencyKey, config)
      this.store.set(receipts(identity.actor, identity.idempotency_key), { hash, result: config })
      this.store.afterCommit(() => runtimePool(this.store)?.configure(config))
      return config
    })
  }
  harness(): HarnessSettings {
    const saved = this.store.get(key)?.harness ?? { version: 0, proxy: { ...DEFAULT_PROXY }, lan_port: 4179 }
    return { ...saved, permission_mode: saved.permission_mode ?? 'ask' }
  }
  saveHarness(input: unknown, identity: CommandIdentity): HarnessSettings {
    const { expected_version, proxy, lan_port, permission_mode } = SaveHarnessSchema.parse(input)
    return this.change('harness', input, identity, settings => {
      this.check(this.harness().version, expected_version)
      for (const runtime of Object.values(settings.runtimes)) if (runtime) delete runtime.last_check
      return settings.harness = { version: expected_version + 1, proxy, lan_port,
        permission_mode: permission_mode ?? settings.harness?.permission_mode ?? 'ask' }
    })
  }
  private previous(identity: CommandIdentity, hash: string): unknown {
    if (!identity.actor || !identity.idempotency_key || identity.idempotency_key.length > 200) throw new ClusterError(400, 'idempotency_key_required', '请提供有效的 Idempotency-Key。')
    const previous = this.store.get(receipts(identity.actor, identity.idempotency_key))
    if (previous && previous.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于其他请求。')
    return previous?.result
  }
  private change<T>(operation: string, input: unknown, identity: CommandIdentity, apply: (settings: ClusterConfiguration) => T): T {
    return this.store.atomic(() => {
      const hash = digest({ operation, input }), previous = this.previous(identity, hash)
      if (previous !== undefined) return previous as T
      const settings = this.read(), result = apply(settings)
      this.store.set(key, settings)
      this.store.set(receipts(identity.actor, identity.idempotency_key), { hash, result })
      this.store.afterCommit(() => runtimePool(this.store)?.invalidate())
      return result
    })
  }
  private check(actual: number, expected: number): void {
    if (actual !== expected) throw new ClusterError(409, 'version_conflict', '配置版本已变化，请重新展开以读取最新配置，再保存。')
  }
  saveRuntime(id: string, input: unknown, identity: CommandIdentity): RuntimeConfiguration {
    const runtime = RuntimeIdSchema.parse(id), { expected_version, api_key, ...fields } = SaveRuntimeSchema.parse(input)
    if (api_key && !isApiRuntime(runtime)) throw new ClusterError(400, 'invalid_secret_target', 'API Key 仅适用于模型 API。')
    if (isLocalRuntime(runtime)) fields.api_key_env = localKeyName(runtime)
    if (runtime === 'provider_api' && api_key && !fields.api_key_env) fields.api_key_env = 'DEEPSEEK_API_KEY'
    if (isApiRuntime(runtime) && fields.path) validateEndpoint(fields.path)
    let rollback: (() => void) | undefined
    try {
      return this.change(`runtime:${runtime}`, input, identity, settings => {
        const current = this.runtime(runtime)
        this.check(current.version, expected_version)
        if (isLocalRuntime(runtime)) fields.label ??= current.label
        if (api_key) rollback = this.secrets.save(fields.api_key_env, api_key)
        const configuration = settings.runtimes[runtime] = { ...fields, ...isLocalRuntime(runtime) ? { api_key_optional: true } : {}, version: expected_version + 1 }
        return isApiRuntime(runtime) ? { ...configuration, api_key_saved: !!this.secrets.read(fields.api_key_env || 'DEEPSEEK_API_KEY') } : configuration
      })
    } catch (error) { rollback?.(); throw error }
  }
  private checkReasoningEffort(model: string, effort: string | undefined, catalog: RuntimeModels) {
    if (effort && !catalog.models.find(item => item.id === model)?.reasoning_efforts?.some(item => item.id === effort))
      throw new ClusterError(400, 'reasoning_effort_unavailable', '所选模型不支持该思考强度，请刷新目录后重新选择。')
  }
  async saveAgentProfile(id: string | undefined, input: unknown, identity: CommandIdentity): Promise<AgentProfile> {
    const parsed = id ? SaveAgentSchema.parse(input) : AgentSchema.parse(input)
    const previous = this.previous(identity, digest({ operation: `agent:${id ?? 'new'}`, input }))
    if (previous !== undefined) return previous as AgentProfile
    const currentAgent = this.read().agents.find(agent => agent.id === id)
    const modelChanged = !currentAgent || currentAgent.runtime !== parsed.runtime || currentAgent.model !== parsed.model
    const checkEffort = parsed.reasoning_effort && (modelChanged || currentAgent.reasoning_effort !== parsed.reasoning_effort)
    const checkFast = parsed.service_tier === 'priority' && (modelChanged || currentAgent.service_tier !== parsed.service_tier)
    let catalog: RuntimeModels | undefined
    if (checkEffort || checkFast) {
      const runtime = this.runtime(parsed.runtime), harness = this.harness()
      try { catalog = await this.catalog(parsed as AgentProfile, modelChanged, true) }
      catch { throw new ClusterError(503, 'models_unavailable', '无法读取模型目录，未保存模型设置。请检查接入并更新模型列表后重试。') }
      if (checkEffort) this.checkReasoningEffort(parsed.model || runtime.model || catalog.default_model, parsed.reasoning_effort, catalog)
      if (digest(runtime) !== digest(this.runtime(parsed.runtime)) || digest(harness) !== digest(this.harness()))
        throw new ClusterError(409, 'version_conflict', '运行时配置已变化，请刷新模型列表后重试。')
    }
    return this.saveAgent(id, input, identity, catalog)
  }
  saveAgent(id: string | undefined, input: unknown, identity: CommandIdentity, catalog?: RuntimeModels): AgentProfile {
    const parsed = id ? SaveAgentSchema.parse(input) : AgentSchema.parse(input)
    return this.change(`agent:${id ?? 'new'}`, input, identity, settings => {
      const existing = id ? settings.agents.find(agent => agent.id === id) : undefined
      if (id && !existing) throw new ClusterError(404, 'agent_not_found', '该 Agent 已被删除。')
      if (existing) this.check(existing.version, (parsed as z.infer<typeof SaveAgentSchema>).expected_version)
      if (id === 'planner' && (parsed.role !== 'planner' || !parsed.enabled)) throw new ClusterError(400, 'invalid_planner', '规划 Agent 必须保持启用和原角色。')
      if ((id === 'orchestrator' && (parsed.role !== 'orchestrator' || !parsed.enabled)) || (id !== 'orchestrator' && parsed.role === 'orchestrator')) throw new ClusterError(400, 'invalid_master', '保留唯一且启用的总控；新建 Agent 请选择子角色。')
      const fields = AgentSchema.parse(Object.fromEntries(Object.entries(parsed).filter(([name]) => name !== 'expected_version')))
      const runtime = this.runtime(fields.runtime)
      const sameModel = existing?.runtime === fields.runtime && existing.model === fields.model
      if (fields.runtime !== 'codex_app_server') delete fields.service_tier
      else if (fields.service_tier === undefined && sameModel && existing.service_tier) fields.service_tier = existing.service_tier
      else if (fields.service_tier === 'priority' && (!sameModel || existing.service_tier !== 'priority'))
        checkFastMode(fields.model || runtime.model || catalog?.default_model || '', catalog)
      if (!fields.chat_replies && existing?.chat_replies) fields.chat_replies = existing.chat_replies
      if (!fields.chat_dispatch && existing?.chat_dispatch) fields.chat_dispatch = existing.chat_dispatch
      if (!fields.agent_md.trim()) fields.agent_md = defaultAgentMd(fields, runtime.model)
      const installed = new Set(this.skills().items.map(skill => skill.id))
      if (fields.skill_ids?.some(skill => !installed.has(skill))) throw new ClusterError(400, 'skill_not_installed', '所选 Skill 已卸载，请刷新后重新选择。')
      const result = { ...fields, id: id ?? randomUUID(), version: (existing?.version ?? 0) + 1 }
      settings.agents = existing ? settings.agents.map(agent => agent.id === id ? result : agent) : [...settings.agents, result]
      return result
    })
  }
  deleteAgent(id: string, input: unknown, identity: CommandIdentity): { deleted: string } {
    const { expected_version } = ProfileVersionSchema.parse(input)
    return this.change(`delete-agent:${id}`, input, identity, settings => {
      if (id === 'planner') throw new ClusterError(400, 'planner_required', '规划 Agent 不能删除。')
      if (id === 'orchestrator') throw new ClusterError(400, 'master_required', '总控不能删除。')
      const agent = settings.agents.find(item => item.id === id)
      if (!agent) throw new ClusterError(404, 'agent_not_found', '该 Agent 已被删除。')
      this.check(agent.version, expected_version)
      settings.agents = settings.agents.filter(item => item.id !== id)
      this.store.delete(avatarKey(id))
      return { deleted: id }
    })
  }
  reasoning(agent: AgentProfile): ReasoningConfiguration {
    if (!agent.enabled) throw new Error('总控请求的 Agent 已停用。')
    if (!isApiRuntime(agent.runtime) && !['codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh'].includes(agent.runtime)) throw new Error('所选运行时的文本会话适配尚未接入。')
    return { agent: this.resolveAgentSkills(agent), runtime: this.runtime(agent.runtime), proxy: this.harness().proxy }
  }
  /** Host-only credential lookup; never include this value in ReasoningConfiguration or receipts. */
  providerKey(configuration: RuntimeConfiguration): string | undefined {
    const name = configuration.api_key_env || 'DEEPSEEK_API_KEY'
    return this.secrets.read(name) ?? (configuration.api_key_env ? process.env[name] : undefined)
  }
  async checkRuntime(id: string, input: unknown, identity: CommandIdentity): Promise<RuntimeConfiguration> {
    const runtime = RuntimeIdSchema.parse(id), { expected_version } = ProfileVersionSchema.parse(input)
    const hash = digest({ operation: `probe:${runtime}`, input }), previous = this.previous(identity, hash)
    if (previous !== undefined) return previous as RuntimeConfiguration
    const pendingKey = JSON.stringify([identity.actor, identity.idempotency_key]), pending = this.probes.get(pendingKey)
    if (pending) {
      if (pending.hash !== hash) throw new ClusterError(409, 'idempotency_conflict', '此幂等键已用于其他请求。')
      return pending.promise
    }
    const configuration = this.runtime(runtime), harness = this.harness()
    this.check(configuration.version, expected_version)
    const promise = this.probe(runtime, configuration).then(last_check => this.change(`probe:${runtime}`, input, identity, settings => {
      this.check(this.runtime(runtime).version, expected_version)
      this.check(this.harness().version, harness.version)
      return settings.runtimes[runtime] = { ...configuration, last_check }
    })).finally(() => this.probes.delete(pendingKey))
    this.probes.set(pendingKey, { hash, promise })
    return promise
  }
  private async probe(id: RuntimeId, configuration: RuntimeConfiguration): Promise<ConnectionCheck> {
    const start = Date.now()
    let status: ConnectionCheck['status'] = 'failed', detail = ''
    try {
      if (id === 'codex_app_server' || id === 'antigravity_cli') {
        const adapter = id === 'antigravity_cli' ? new AgyReasoner({ timeout_ms: 45000 }) : new CodexReasoner({ timeout_ms: 20000 })
        const output = await meteredReasoner(this.store, adapter).run('researcher', '连接检查。仅回复 JSON：role 为 researcher，reply 为 ready。',
          { type: 'object', additionalProperties: false, properties: { role: { type: 'string', enum: ['researcher'] }, reply: { type: 'string', enum: ['ready'] } }, required: ['role', 'reply'] },
          new AbortController().signal, { runtime: configuration, proxy: this.harness().proxy, agent: { ...this.agents().find(agent => agent.id === 'orchestrator')!, runtime: id, role: 'researcher', model: '', service_tier: undefined, agent_md: '', skills: [], prompts: [] } })
        z.object({ role: z.literal('researcher'), reply: z.literal('ready') }).strict().parse(output.output)
        status = 'reachable'; detail = `接入成功：${id === 'antigravity_cli' ? 'Google 官方 agy CLI' : 'App Server'} 与模型已返回有效文本回执。业务工具、审批与恢复仍待验收。`
      } else if (isApiRuntime(id) || id === 'dsh') {
        const adapter = id === 'dsh' ? new DshReasoner({ apiKey: runtime => this.providerKey(runtime), timeout_ms: 30000 })
          : new ProviderReasoner({ apiKey: runtime => this.providerKey(runtime), timeout_ms: 20000 })
        const result = await meteredReasoner(this.store, adapter).run('researcher', '连接检查。仅回复 JSON：role 为 researcher，reply 为 ready。',
          { type: 'object', additionalProperties: false, properties: { role: { type: 'string', enum: ['researcher'] }, reply: { type: 'string', enum: ['ready'] } }, required: ['role', 'reply'] },
          new AbortController().signal, { runtime: configuration, proxy: this.harness().proxy,
            agent: { ...this.agents().find(agent => agent.id === 'orchestrator')!, runtime: id, role: 'researcher', model: '', service_tier: undefined, agent_md: '', skills: [], prompts: [] } })
        z.object({ role: z.literal('researcher'), reply: z.literal('ready') }).strict().parse(result.output)
        status = 'reachable'; detail = `${id === 'dsh' ? 'DSH 官方宿主' : '模型 API'} 已返回有效文本回执；工具执行仍须单独授权和验收。`
      } else {
        const binary = configuration.path || 'claude'
        if (!isAbsolute(binary) && !/^[\w.-]+$/.test(binary)) throw new Error('invalid binary')
        const { stdout } = await execute(binary, ['--version'], { windowsHide: true, timeout: 8000, maxBuffer: 16384, env: runtimeEnvironment(this.harness().proxy) })
        if (!stdout.trim()) throw new Error('empty version')
        status = 'available'; detail = '可执行入口已响应版本检查；当前通用任务适配尚未接入，不能派发业务任务。'
      }
    } catch (error) { detail = id === 'codex_app_server' || id === 'antigravity_cli' ? '连接未成功：请检查官方可执行路径、账号、模型、网络、无工具策略或超时；未派发业务任务。'
      : isApiRuntime(id) ? error instanceof Error && error.message.startsWith('模型 API ') ? error.message : '模型 API 连接未成功：未收到有效身份回执，请检查密钥、地址、模型、网络和超时。' : '路径或入口检查失败：请检查文件是否存在、是否为可执行文件及运行权限。' }
    return { status, detail, checked_at: new Date().toISOString(), duration_ms: Date.now() - start }
  }
}
