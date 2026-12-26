/** Select model references only. Connection details and credentials stay in the runtime editor. */
import { useState, type FormEvent } from 'react'
import { AUXILIARY_FEATURES, AUXILIARY_LABELS, MAX_AUXILIARY_CONCURRENCY, MODEL_FAMILIES, TRANSLATION_LANGUAGES,
  type AuxiliaryFeature, type AuxiliaryRule, type AuxiliarySettings, type AuxiliaryTarget, type ModelFamily } from '../cluster/auxiliary-model.ts'
import { isApiRuntime, type RuntimeProfile } from '../cluster/model.ts'
import type { AgentModels } from '../cluster/configuration-model.ts'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { Button, Input, Select, Switch } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import { AgentReasoningEffort, RuntimeModelSelect, useRuntimeCatalog } from './cluster-profiles.tsx'

const familyLabels: Record<ModelFamily, string> = { gemini: 'Gemini', codex: 'Codex', claude: 'Claude', deepseek: 'DeepSeek', other: '其他模型' }
type Catalog = ReturnType<typeof useRuntimeCatalog>
function runtimeOptions(profiles: RuntimeProfile[], selected?: AuxiliaryTarget, prefix = '') {
  const options = profiles.map(({ id, label, status }) => {
    const name = profiles.some(p => p.id !== id && p.label === label) ? `${label} · ${id.slice(-8)}` : label
    return { value: id, label: prefix + name + (status === 'not_installed' ? ' · 入口不可用' : ''), disabled: status === 'not_installed' }
  })
  if (selected && !profiles.some(p => p.id === selected.runtime)) options.push({ value: selected.runtime, label: '已保存的接口不存在', disabled: true })
  return options
}
function useTargetCatalog(profiles: RuntimeProfile[], target?: AuxiliaryTarget) {
  const profile = profiles.find(p => p.id === target?.runtime)
  return useRuntimeCatalog(profile?.id, target?.model ?? '', String(profile?.configuration?.version ?? ''))
}
function CatalogNotice({ target, profiles, catalog }: { target?: AuxiliaryTarget; profiles: RuntimeProfile[]; catalog: Catalog }) {
  if (!target) return null
  const profile = profiles.find(p => p.id === target.runtime)
  if (!profile || profile.status === 'not_installed') return <Message error>该接口不可用，请在 Agents 中检查接入配置或更换接口。</Message>
  const { loading, error, data, currentModel } = catalog
  const missing = target.model && !currentModel && data?.status === 'available' && data.models.length > 0
  const warning = error || (data?.status !== 'available' || !data.models.length ? data?.detail : '')
    || (missing ? '已选模型不在当前目录中，请刷新或更换模型。' : '')
    || (profile.configuration?.last_check?.status === 'failed' ? '上次连接检测失败，请在 Agents 中检查接口。' : '')
  return <div className="fc-catalog-actions">
    <small role="status" className="fc-field-note">{loading ? '正在读取模型目录…' : warning ||
      (!isApiRuntime(target.runtime) ? '启动原生运行时可能需要更长时间。' : '已读取接口模型目录。')}</small>
    <Button variant="outline" size="sm" disabled={loading} onClick={() => void catalog.load(true)}>刷新模型目录</Button>
  </div>
}
function TargetFields({ label, profiles, target, catalog, change }: {
  label: string; profiles: RuntimeProfile[]; target?: AuxiliaryTarget; catalog: Catalog; change: (target?: AuxiliaryTarget) => void
}) {
  const profile = profiles.find(p => p.id === target?.runtime)
  return <>
    <div className="fc-aux-fields">
      <label>{label}接口<Select ariaLabel={label + '接口'} value={target?.runtime ?? ''}
        options={[{ value: '', label: '未指定' }, ...runtimeOptions(profiles, target)]}
        onChange={id => {
          const next = profiles.find(p => p.id === id)
          change(next ? { runtime: next.id, model: '' } : undefined)
        }} /></label>
      <label>{label}<RuntimeModelSelect label={label} model={target?.model ?? ''} disabled={!profile}
        catalog={catalog} explicit={{ configured: profile?.configuration?.model }}
        onChange={model => { if (target) change({ ...target, model }) }} /></label>
    </div>
    <CatalogNotice profiles={profiles} target={target} catalog={catalog} />
  </>
}

function FeatureFields({ feature, settings, profiles, defaults, master, update }: {
  feature: AuxiliaryFeature; settings: AuxiliarySettings; profiles: RuntimeProfile[]; defaults: Catalog
  master?: AgentModels; update: (changes: Partial<AuxiliarySettings>) => void
}) {
  const label = AUXILIARY_LABELS[feature], rule = settings.features[feature]
  const change = (changes: Partial<AuxiliaryRule>) => update({ features: { ...settings.features, [feature]: { ...rule, ...changes } } })
  const target = rule.source === 'custom' ? rule.target : undefined, profile = profiles.find(p => p.id === target?.runtime)
  const custom = useTargetCatalog(profiles, target)
  const catalog = rule.source === 'default' ? defaults : custom
  const active = rule.source === 'master' ? master?.current_model : rule.source === 'default' ? settings.default_model?.model : target?.model
  const model = rule.source === 'master' ? master?.models.find(m => m.id === active) : active && !catalog.error ? catalog.currentModel : undefined
  function choose(value: string) {
    if (value === 'master' || value === 'default') change({ source: value, target: undefined, reasoning_effort: '' })
    else {
      const next = profiles.find(p => p.id === value)
      if (next) change({ source: 'custom', target: { runtime: next.id, model: '' }, reasoning_effort: '' })
    }
  }
  return <section className="fc-aux-feature" aria-label={label}>
    <div className="fc-section-heading">
      <strong>{label}</strong>
      <span className="fc-aux-toggle"><small>{!rule.enabled ? '关闭' : rule.source === 'default' && !active ? '待配置' : '开启'}</small>
        <Switch label={label} checked={rule.enabled} onChange={enabled => change(!enabled && target && !target.model
          ? { enabled, source: 'default', target: undefined, reasoning_effort: '' } : { enabled })} /></span>
    </div>
    {rule.enabled && <>
      <div className="fc-aux-fields">
        <label>使用模型<Select ariaLabel={label + '使用模型'} value={target?.runtime ?? rule.source} onChange={choose}
          options={[{ value: 'default', label: '跟随默认辅助模型' }, { value: 'master', label: '跟随总控模型' }, ...runtimeOptions(profiles, target, '指定 · ')]} /></label>
        {target && <label>指定模型<RuntimeModelSelect label={label + '指定模型'} model={target.model} disabled={!profile}
          catalog={custom} explicit={{ configured: profile?.configuration?.model }} onChange={model => change({ target: { ...target, model }, reasoning_effort: '' })} /></label>}
        {feature === 'translation' && <label>目标语言<Select ariaLabel="目标语言" value={settings.target_language}
          options={TRANSLATION_LANGUAGES.map(name => ({ label: name, value: name }))} onChange={target_language => update({ target_language })} /></label>}
        <AgentReasoningEffort label="思考强度" ariaLabel={label + '思考强度'} modelDefault model={model} value={rule.reasoning_effort}
          onChange={reasoning_effort => change({ reasoning_effort })} />
      </div>
      {rule.source === 'master' && <small className="fc-field-note">总控当前使用 {master?.current_model || '运行时默认模型'}
        {master && master.status !== 'available' && `。 ${master.detail}`}</small>}
      <CatalogNotice target={target} profiles={profiles} catalog={custom} />
      {feature === 'translation' && <div className="fc-aux-families" role="group" aria-label="适用模型">
        <span>适用模型</span>
        {MODEL_FAMILIES.map(id => <label className="fc-checkbox" key={id}>
          <input type="checkbox" checked={settings.applicable_models.includes(id)}
            onChange={event => update({ applicable_models: event.target.checked ? [...settings.applicable_models, id] : settings.applicable_models.filter(m => m !== id) })} />
          {familyLabels[id]}</label>)}
      </div>}
    </>}
  </section>
}

export function AuxiliaryModelSettings() {
  const { call } = usePanel()
  const page = usePoll(async () => {
    const [settings, profiles] = await Promise.all([call('GET auxiliary-settings'), call('GET runtime-profiles')])
    if (!Array.isArray(profiles) || !Array.isArray(settings?.applicable_models)
      || !AUXILIARY_FEATURES.every(key => settings.features?.[key])) throw new Error('辅助模型配置不完整。')
    return { settings, profiles }
  }, [call], 30000)
  return <section className="fc-auxiliary" aria-label="辅助模型">
    <p>在 Agents 中管理接口。关闭或未指定模型时，思考摘要显示原文，标题和记忆沿用原有处理方式。</p>
    {page.error && <Message error>无法读取辅助模型设置。<Button variant="outline" onClick={() => void page.reload()}>重试</Button></Message>}
    {!page.data && !page.error && <p role="status">正在读取辅助模型设置…</p>}
    {page.data && <SettingsForm saved={page.data.settings} profiles={page.data.profiles} reload={page.reload} />}
  </section>
}

function SettingsForm({ saved, profiles, reload }: { saved: AuxiliarySettings; profiles: RuntimeProfile[]; reload: () => Promise<void> }) {
  const { call } = usePanel(), action = useMutation(reload)
  const [draft, setDraft] = useState<AuxiliarySettings>(), [notice, setNotice] = useState('')
  const settings = draft ?? saved, defaults = useTargetCatalog(profiles, settings.default_model)
  const fallback = useTargetCatalog(profiles, settings.allow_cloud_fallback ? settings.fallback_model : undefined)
  const followsMaster = AUXILIARY_FEATURES.some(key => settings.features[key].enabled && settings.features[key].source === 'master')
  const master = usePoll(() => call('GET agent-profiles/:id/models', { id: 'orchestrator' }), [call], followsMaster ? 30000 : null)
  const update = (changes: Partial<AuxiliarySettings>) => {
    setDraft({ ...settings, ...changes }); setNotice(''); action.clearError()
  }
  function setDefault(default_model?: AuxiliaryTarget) {
    const features = { ...settings.features }
    for (const key of AUXILIARY_FEATURES) if (features[key].source === 'default') features[key] = { ...features[key], reasoning_effort: '' }
    update({ default_model, features })
  }
  const conflict = settings.version !== saved.version
  const incomplete = AUXILIARY_FEATURES.find(key => settings.features[key].source === 'custom' && !settings.features[key].target?.model)
  const invalid = settings.default_model && !settings.default_model.model ? '请选择默认辅助模型，或将接口改为未指定。'
    : incomplete ? `请为${AUXILIARY_LABELS[incomplete]}选择具体模型。`
    : settings.allow_cloud_fallback && !settings.fallback_model?.model ? '开启云端回退须指定回退接口和模型。' : ''
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (invalid || conflict) return
    const { version, warnings: _warnings, ...fields } = settings
    setNotice('')
    const result = await action.mutate('PUT auxiliary-settings', { body: { ...fields, expected_version: version } })
    if (result) { setDraft(undefined); setNotice('辅助模型设置已保存。新设置将在后续工作中生效。') }
  }
  return <form className="fc-form" onSubmit={submit} aria-busy={action.busy}
    data-unsaved={draft && JSON.stringify(draft) !== JSON.stringify(saved) || undefined}>
    <fieldset className="fc-editor-fields" disabled={action.busy}>
      <TargetFields label="默认辅助模型" target={settings.default_model} profiles={profiles} catalog={defaults} change={setDefault} />
      <small className="fc-field-note">思考强度仅显示接口声明的可选档位。未提供档位时使用模型默认值。</small>
      {AUXILIARY_FEATURES.map(feature => <FeatureFields key={feature} feature={feature} settings={settings} profiles={profiles}
        defaults={defaults} master={master.data} update={update} />)}
      {followsMaster && master.error && <Message error>无法读取总控模型，请在 Agents 中检查当前总控配置。</Message>}
      <section className="fc-aux-feature" aria-label="高级设置">
        <strong>高级设置</strong>
        <div className="fc-aux-fields">
          <label>最大并发请求<Input type="number" min={1} max={MAX_AUXILIARY_CONCURRENCY} step={1} required
            value={settings.max_concurrency || ''} onChange={event => update({ max_concurrency: Number(event.target.value) })} /></label>
          <div className="fc-aux-toggle">允许云端回退<Switch label="允许云端回退" checked={settings.allow_cloud_fallback}
            onChange={allow_cloud_fallback => update({ allow_cloud_fallback, fallback_model: undefined })} /></div>
        </div>
        {settings.allow_cloud_fallback && <>
          <Message>启用回退后，辅助请求失败时，相关思考摘要、用户消息或记忆内容可能会发送至其他服务。请确认回退目标可信。</Message>
          <TargetFields label="回退模型" target={settings.fallback_model} profiles={profiles} catalog={fallback}
            change={fallback_model => update({ fallback_model })} />
        </>}
      </section>
    </fieldset>
    {notice && <Message>{notice}</Message>}
    {saved.warnings?.map(warning => <Message key={warning} error>{warning}</Message>)}
    {action.error && <Message error>{action.error}</Message>}
    {conflict && <Message error>辅助模型设置已在别处更新。<Button disabled={action.busy}
      onClick={() => { setDraft(undefined); action.clearError() }}>放弃修改并读取新设置</Button></Message>}
    <div className="fc-actions fc-settings-actions">
      {invalid && <small className="fc-field-note" role="status">{invalid}</small>}
      <Button variant="primary" type="submit" disabled={action.busy || !!invalid || conflict}>{action.busy ? '正在保存…' : '保存辅助模型设置'}</Button>
    </div>
  </form>
}
