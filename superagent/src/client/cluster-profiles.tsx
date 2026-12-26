/** Inline runtime and agent configuration editors shared by both management hosts. */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { usePoll, type Call } from './api.ts'
import { usePanel } from './provider.tsx'
import { Button, Icon, Input, Select } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import { ROLES, RUNTIME_PROFILES, isApiRuntime, isLocalRuntime, type RuntimeProfile } from '../cluster/model.ts'
import { ROLE_NAMES, ROLE_DESCRIPTIONS, DEFAULT_CHAT_REPLIES, DEFAULT_CHAT_DISPATCH, roleName, type AgentProfile, type AgentFields, type ProfileText } from '../cluster/configuration-model.ts'
import { defaultAgentMd } from '../cluster/agent-defaults.ts'
import { AgentSkillSelection } from './cluster-skills.tsx'
import { AgentAvatar } from './agent-avatar.tsx'
import { AgentAvatarEditor } from './agent-avatar-editor.tsx'
import { CodexSpeed } from './codex-speed.tsx'
import type { RuntimeCatalog, RuntimeModel, ServiceTier } from '../cluster/configuration-model.ts'
import type { RuntimeAccount } from '../cluster/runtime-account.ts'
import { readRuntimeAccount, saveRuntimeAccount } from './runtime-account-cache.ts'

const time = (at: string) => new Date(at).toLocaleString('zh-CN', { hour12: false })
const CHECK_NAMES = { reachable: '已接通', available: '入口可用', failed: '检测失败', unsupported: '暂不支持此检查' }
const ENTRY_NAMES = { configuration: '手动配置', environment: '环境变量', installation: '桌面版自动发现', path: 'PATH 自动发现', missing: '未发现入口' }

export function RuntimeCard({ profile, changed }: { profile: RuntimeProfile; changed: () => Promise<unknown> }) {
  const [open, setOpen] = useState(false)
  const check = profile.configuration?.last_check
  const missing = profile.status === 'not_installed' || profile.entry?.available === false
  const status = missing ? isApiRuntime(profile.id) ? '待配置接入地址' : '未安装 / 入口不可用' : profile.status === 'integrated' ? '已接入' : '待接入'
  return <section className={`fc-card fc-profile-card${open ? ' is-expanded' : ''}`}>
    <button type="button" className="fc-profile-toggle" aria-expanded={open} aria-controls={`runtime-${profile.id}`} onClick={() => setOpen(!open)}>
      <div className="fc-section-heading"><Icon name="session" /><span className="fc-badge">{status}</span></div>
      <h3>{profile.label}</h3><p>{profile.detail}</p>
      <small className="fc-field-note" aria-label="连接检测状态">{check ? `上次连接检测：${CHECK_NAMES[check.status]}` : '连接未检查'}</small>
      <div className="fc-runtime-entry"><small>{isApiRuntime(profile.id) ? '接入地址' : '当前接入路径'} · {ENTRY_NAMES[profile.entry?.source ?? 'missing']}{profile.entry?.path && !profile.entry.available ? ' · 路径不可用' : ''}</small><code>{profile.entry?.path || '尚未配置或未在 PATH 中找到'}</code></div>
      <span className="fc-profile-link">{open ? '收起配置' : '配置路径与检查连接'}<Icon name={open ? 'chevron-up' : 'chevron-down'} /></span>
    </button>
    {open && <div id={`runtime-${profile.id}`} className="fc-profile-body"><RuntimeEditor key={profile.id} profile={profile} changed={changed} /></div>}
  </section>
}
function RuntimeEditor({ profile, changed }: { profile: RuntimeProfile; changed: () => Promise<unknown> }) {
  const [saved, setSaved] = useState(profile.configuration ?? { path: '', model: '', api_key_env: '', version: 0 })
  const [path, setPath] = useState(saved.path), [model, setModel] = useState(saved.model), [apiKey, setApiKey] = useState('')
  const [label, setLabel] = useState(saved.label || profile.label)
  const [notice, setNotice] = useState('')
  const action = useMutation(changed), dirty = path !== saved.path || model !== saved.model || !!apiKey || label !== (saved.label || profile.label)
  async function submit(event: FormEvent) {
    event.preventDefault(); setNotice('')
    const result = await action.mutate('PUT runtime-profiles/:id', { id: profile.id, body: { expected_version: saved.version, path, model,
      api_key_env: saved.api_key_env, ...isLocalRuntime(profile.id) ? { label } : {}, ...(apiKey ? { api_key: apiKey } : {}) } })
    if (result) { setSaved(result); setPath(result.path); setModel(result.model); setApiKey(''); setNotice('接入配置已保存。') }
  }
  async function check() {
    setNotice('')
    const result = await action.mutate('POST runtime-profiles/:id/check', { id: profile.id, body: { expected_version: saved.version } })
    if (result) setSaved(result)
  }
  const api = isApiRuntime(profile.id), local = isLocalRuntime(profile.id)
  const desktopCodex = profile.id === 'codex_app_server' && path === 'codex-desktop'
  const accountScope = JSON.stringify([profile.id, saved.path, profile.entry?.path ?? ''])
  return <form className="fc-form" onSubmit={event => { void submit(event) }}>
    {local && <label>接口名称<Input required value={label} maxLength={120} disabled={action.busy} onChange={event => setLabel(event.target.value)} /></label>}
    {profile.id === 'codex_app_server' && <label className="fc-checkbox" style={{ flexDirection: 'row', alignItems: 'center' }}><input type="checkbox" checked={desktopCodex} disabled={action.busy} onChange={event => { setPath(event.target.checked ? 'codex-desktop' : ''); setNotice('') }} />自动发现桌面版 Codex</label>}
    {desktopCodex ? <p className="fc-field-note">通过 Windows 安装信息定位，应用更新后自动使用新版。未安装桌面版时会提示入口不可用。</p> : <label>{api ? 'API 基础地址' : '可执行文件路径'}<Input value={path} disabled={action.busy} maxLength={2048} onChange={event => { setPath(event.target.value); setNotice('') }} placeholder={api ? 'https://api.deepseek.com' : profile.id === 'antigravity_cli' ? 'Google 官方 agy.exe 路径；留空从 PATH 查找' : '填写完整路径，留空使用系统默认入口'} /></label>}
    {!path && profile.entry?.path && <p className="fc-field-note">留空时使用：<code>{profile.entry.path}</code>（{ENTRY_NAMES[profile.entry.source]}）</p>}
    {['codex_app_server', 'claude_cli', 'antigravity_cli'].includes(profile.id) && <RuntimeAccountInfo key={accountScope} id={profile.id} scope={accountScope} dirty={path !== saved.path} />}
    {local && <p className="fc-field-note">填写 OpenAI 兼容服务的基础地址，例如 Ollama：http://127.0.0.1:11434/v1，LM Studio：http://127.0.0.1:1234/v1。模型请求直连此地址；工具仍按会话权限调度。</p>}
    <label>默认模型<Input value={model} disabled={action.busy} maxLength={200} onChange={event => { setModel(event.target.value); setNotice('') }} placeholder={local ? '填写服务中已安装或已加载的模型 ID' : '留空使用运行时默认模型'} /></label>
    {api && <p className="fc-field-note" role="note">API 模型暂未实现上下文压缩。长对话或大量工具输出可能达到所选模型的上下文上限；届时请新建会话并交接必要资料。后台任务记忆和项目记忆仍可整理，不能代替当前会话的上下文压缩。</p>}
    {api && <label>{local ? 'API Key（可选）' : 'API Key'}<Input type="password" autoComplete="new-password" spellCheck={false} maxLength={4096} value={apiKey} disabled={action.busy} onChange={event => { setApiKey(event.target.value); setNotice('') }} placeholder={saved.api_key_saved ? '已保存，留空保留原密钥' : local ? '服务要求认证时填写' : '粘贴 DeepSeek API Key'} /><small>{saved.api_key_saved ? '已保存密钥。' : local ? '未配置认证密钥。' : '尚未保存密钥。'}密钥保存在本项目的 .env.local 文件中，保存后立即生效；留空保留原密钥。</small></label>}
    <p className="fc-field-note">{api || ['codex_app_server', 'antigravity_cli', 'dsh'].includes(profile.id) ? '检查连接将使用已保存的模型发起一次真实文本调用，可能产生少量用量。保存后对新会话生效。' : '检查 --version 响应；业务会话和工具接入仍待实现。'}</p>
    {profile.id === 'dsh' && <p className="fc-field-note">留空使用本项目内的官方 DSH 宿主；当前不驱动其他外部 dsh 可执行文件。模型由此处默认值或 Agent 指定值决定。密钥按 api_key_env 或项目 DEEPSEEK_API_KEY 读取。</p>}
    {dirty && <p className="fc-field-note">有未保存的更改，请先保存再检查连接。</p>}
    {notice && <Message>{notice}</Message>}{action.error && <Message error>{action.error}</Message>}
    {saved.last_check && <div className="fc-connection-result" role="status" data-status={saved.last_check.status}><strong>{CHECK_NAMES[saved.last_check.status]}</strong><p>{saved.last_check.detail}</p><small>{time(saved.last_check.checked_at)} · {saved.last_check.duration_ms} ms{dirty ? ' · 对应上次保存的配置' : ''}</small></div>}
    <div className="fc-actions"><Button variant="primary" type="submit" disabled={action.busy}>{action.busy ? '正在处理…' : '保存接入配置'}</Button><Button variant="outline" disabled={action.busy || dirty} onClick={() => { void check() }}>检查连接</Button></div>
  </form>
}
export function AddLocalRuntime({ changed }: { changed: () => Promise<unknown> }) {
  const [open, setOpen] = useState(false), [label, setLabel] = useState(''), [path, setPath] = useState('http://127.0.0.1:1234/v1'), [model, setModel] = useState('')
  const action = useMutation(changed)
  return <section className="fc-card"><Button variant="outline" icon={<Icon name="plus" />} onClick={() => setOpen(!open)}>添加本地模型接口</Button>
    {open && <form className="fc-form" onSubmit={event => { event.preventDefault(); void action.mutate('POST runtime-profiles', { body: { label, path, model } }).then(result => { if (result) { setOpen(false); setLabel(''); setModel('') } }) }}>
      <label>接口名称<Input required maxLength={120} value={label} disabled={action.busy} onChange={event => setLabel(event.target.value)} placeholder="例如 LM Studio 或第二台模型服务" /></label>
      <label>API 基础地址<Input required maxLength={2048} value={path} disabled={action.busy} onChange={event => setPath(event.target.value)} /></label>
      <label>默认模型<Input maxLength={200} value={model} disabled={action.busy} onChange={event => setModel(event.target.value)} placeholder="服务中已安装或已加载的模型 ID" /></label>
      {action.error && <Message error>{action.error}</Message>}
      <Button type="submit" variant="primary" disabled={action.busy}>保存本地模型接口</Button>
    </form>}
  </section>
}
function RuntimeAccountInfo({ id, scope, dirty }: { id: RuntimeProfile['id']; scope: string; dirty: boolean }) {
  const { call } = usePanel(), [busy, setBusy] = useState(false), [failed, setFailed] = useState(false)
  const [data, setData] = useState(() => readRuntimeAccount(id, scope)), current = useRef(data), generation = useRef(0)
  const load = useCallback(async (refresh = false) => {
    const epoch = generation.current
    setBusy(true)
    try {
      const value = await call('GET runtime-profiles/:id/account', { id, ...refresh ? { query: { refresh: '1' as const } } : {} })
      if (epoch !== generation.current) return
      const previous = current.current
      const next: RuntimeAccount = previous?.status === 'available' && ['unavailable', 'unsupported'].includes(value.status)
        ? { ...previous, refresh_error: { detail: value.detail, checked_at: value.checked_at } } : value
      current.current = next; saveRuntimeAccount(id, scope, next); setData(next); setFailed(false)
    } catch { if (epoch === generation.current) setFailed(true) }
    finally { if (epoch === generation.current) setBusy(false) }
  }, [call, id, scope])
  // A remount checks the host's durable snapshot once. No timer or visibility listener starts another CLI query.
  useEffect(() => { void load(); return () => { generation.current++ } }, [load])
  return <div className="fc-runtime-account" role="status" aria-label="当前接入账号">
    <div className="fc-section-heading"><strong>当前接入账号</strong><Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { void load(true) }}>{busy ? '读取中…' : '刷新账号'}</Button></div>
    {!data ? <p>{failed ? '账号读取失败，请重试。' : '正在读取 CLI 登录账号…'}</p> : <>
      <p><strong>{data.email ?? (data.status === 'available' ? '已认证 · CLI 未提供账号邮箱' : data.status === 'logged_out' ? '未登录' : data.status === 'not_installed' ? 'CLI 未安装或路径不可用' : data.status === 'unsupported' ? '暂不支持读取账号' : '暂时无法读取账号')}</strong></p>
      {(data.plan || data.auth_method) && <p>{[data.plan, data.auth_method].filter(Boolean).join(' · ')}</p>}
      <small>{data.detail}</small>
      {data.checked_at && <small>上次读取：{time(data.checked_at)}</small>}
      {(failed || data.refresh_error) && <p>刷新失败，显示上次读取的账号。{data.refresh_error?.checked_at && ` 最近尝试：${time(data.refresh_error.checked_at)}。`}</p>}
    </>}
    {dirty && <small>显示的是已保存入口的账号；保存新路径后重新读取。</small>}
  </div>
}
function TextEntries({ kind, entries, setEntries, disabled }: { kind: 'Prompt'; entries: ProfileText[]; setEntries: (value: ProfileText[]) => void; disabled: boolean }) {
  return <fieldset className="fc-text-entries" disabled={disabled}><legend>{kind} 配置</legend>
    <p className="fc-field-note">用于补充输出格式、语言或特定场景要求。这里保存的 Prompt 用于该 Agent 的新会话；本次任务目标在对话中输入。</p>
    {entries.map((entry, index) => <div className="fc-text-entry" key={entry.id}>
      <div className="fc-section-heading"><label>{kind} 名称 {index + 1}<Input required maxLength={120} value={entry.name} onChange={event => setEntries(entries.map(item => item.id === entry.id ? { ...item, name: event.target.value } : item))} /></label><Button variant="outline" aria-label={`移除 ${kind} ${index + 1}`} icon={<Icon name="trash" />} onClick={() => setEntries(entries.filter(item => item.id !== entry.id))}>移除</Button></div>
      <label>{kind} 内容 {index + 1}<textarea rows={4} maxLength={16000} value={entry.content} onChange={event => setEntries(entries.map(item => item.id === entry.id ? { ...item, content: event.target.value } : item))} /></label>
    </div>)}
    {!entries.length && <p>尚未添加 {kind}。</p>}
    <Button variant="outline" icon={<Icon name="plus" />} disabled={entries.length >= 32} onClick={() => setEntries([...entries, { id: crypto.randomUUID(), name: '', content: '' }])}>添加 {kind}</Button>
  </fieldset>
}
const EFFORT_NAMES: Record<string, string> = { none: '不启用', off: '关闭', minimal: '极低', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: '极高' }
const effortName = (id: string) => Object.hasOwn(EFFORT_NAMES, id) ? `${EFFORT_NAMES[id]}（${id}）` : id
export function AgentReasoningEffort({ model, defaultEffort, value, onChange, disabled, label = '模型思考强度', compact = false, ariaLabel, modelDefault = false }: {
  model?: RuntimeModel; defaultEffort?: string; value: string; onChange: (value: string) => void; disabled?: boolean; label?: string; compact?: boolean
  ariaLabel?: string; modelDefault?: boolean
}) {
  const efforts = model?.reasoning_efforts ?? [], inherited = defaultEffort || model?.default_reasoning_effort
  const name = (id: string) => compact ? EFFORT_NAMES[id] ?? id : effortName(id)
  const defaultLabel = efforts.length ? compact ? inherited ? name(inherited) : '默认' : `默认${inherited ? ` · ${name(inherited)}` : ''}`
    : compact ? model?.reasoning_status === 'unsupported' ? '固定' : '未读取' : model?.reasoning_status === 'unsupported' ? '当前模型不支持调节' : model ? '尚未查询到可选强度' : '思考强度未读取'
  const options = [
    { value: '', label: modelDefault ? `模型默认${inherited ? ` · ${name(inherited)}` : ''}` : defaultLabel },
    ...(value && !efforts.some(item => item.id === value) ? [{ value, label: `${name(value)} · 当前配置不可用`, disabled: true }] : []),
    ...efforts.map(item => ({ value: item.id, label: name(item.id), title: item.label })),
  ]
  return <label className={`fc-effort-control${compact ? ' is-compact' : ''}`} title={compact ? '选择思考强度' : model?.reasoning_detail}>
    {!compact && label}<Select variant={compact ? 'compact' : 'default'} ariaLabel={ariaLabel ?? label} value={value}
      displayValue={compact ? (value ? name(value) : defaultLabel) : undefined}
      disabled={disabled || !efforts.length && !value} options={options} onChange={onChange} /></label>
}
type CatalogEntry = { data?: RuntimeCatalog; pending?: Promise<RuntimeCatalog> }
// Scope successful snapshots and concurrent reads to this panel, without persisting account metadata.
const formCatalogs = new WeakMap<Call, Map<string, CatalogEntry>>()
function formCatalog(call: Call, key: string): CatalogEntry {
  let catalogs = formCatalogs.get(call)
  if (!catalogs) { catalogs = new Map(); formCatalogs.set(call, catalogs) }
  let entry = catalogs.get(key)
  if (!entry) {
    if (catalogs.size >= 32) catalogs.delete(catalogs.keys().next().value!)
    entry = {}; catalogs.set(key, entry)
  }
  return entry
}
function readFormCatalog(call: Call, entry: CatalogEntry, runtime: AgentFields['runtime'], model: string, fresh: boolean) {
  if (entry.pending) return entry.pending
  if (!fresh && entry.data) return Promise.resolve(entry.data)
  const pending = call('GET runtime-profiles/:id/models', { id: runtime, query: { ...(fresh ? { refresh: '1' } : {}), ...(model ? { model } : {}) } }).then(data => {
    if (entry.pending === pending && data.status !== 'unavailable') entry.data = data
    return data
  }).finally(() => { if (entry.pending === pending) entry.pending = undefined })
  entry.pending = pending
  return pending
}
/** Auxiliary and Agent selectors share the same cache, in-flight requests and stale-response guard. */
export function useRuntimeCatalog(runtime: AgentFields['runtime'] | undefined, model: string, scope = '') {
  const { call } = usePanel()
  const selectedModel = runtime === 'antigravity_cli' ? model : '', key = JSON.stringify([runtime, selectedModel, scope])
  const entry = formCatalog(call, key), generation = useRef(0), previous = useRef({ runtime, selectedModel })
  const [result, setResult] = useState<{ entry: CatalogEntry; data?: RuntimeCatalog; error?: string; loading: boolean }>(() => ({ entry, data: entry.data, loading: true }))
  const load = useCallback(async (fresh = false) => {
    if (!runtime) return
    const current = ++generation.current
    setResult({ entry, data: entry.data, loading: true })
    try {
      const data = await readFormCatalog(call, entry, runtime, selectedModel, fresh)
      if (current === generation.current) setResult({ entry, data: data.status === 'unavailable' ? entry.data ?? data : data,
        error: data.status === 'unavailable' ? `${data.detail}${entry.data ? ' 当前显示上次读取结果。' : ''}` : undefined, loading: false })
    } catch {
      if (current === generation.current) setResult({ entry, data: entry.data,
        error: `模型目录读取失败，请重试。${entry.data ? '当前显示上次读取结果。' : ''}`, loading: false })
    }
  }, [call, entry, runtime, selectedModel])
  useEffect(() => {
    const changed = previous.current.runtime !== runtime || previous.current.selectedModel !== selectedModel
    previous.current = { runtime, selectedModel }
    void load(changed)
    return () => { generation.current++ }
  }, [load, runtime, selectedModel])
  // A different runtime/model must never render the preceding request's catalog.
  const state = result.entry === entry ? result : { entry, data: entry.data, loading: true }, data = state.data
  const currentModel = data?.models.find(item => item.id === (model || data.default_model))
  return { ...state, currentModel, load }
}

export function RuntimeModelSelect({ model, catalog, onChange, explicit, label = 'Agent 模型', disabled }: {
  model: string; catalog: ReturnType<typeof useRuntimeCatalog>; onChange: (model: string) => void
  explicit?: { configured?: string }; label?: string; disabled?: boolean
}) {
  const { data, currentModel, load } = catalog
  const missing = !!model && !currentModel
  const configured = explicit && !data?.models.length ? data?.default_model || explicit.configured : undefined
  const modelOptions = [
    { value: '', label: explicit ? '请选择模型' : `继承默认 · ${data?.default_model || (data?.status === 'available' ? '接入未提供默认模型' : '运行时默认值未读取')}` },
    ...(configured && !data?.models.some(item => item.id === configured) ? [{ value: configured, label: `${configured} · 接口默认` }] : []),
    ...(missing && model !== configured ? [{ value: model, label: `${model} · ${data ? '未在当前目录中' : '保留当前配置'}` }] : []),
    ...(data?.models.map(item => ({ value: item.id, label: item.label })) ?? []),
  ]
  return <Select ariaLabel={label} value={model} options={modelOptions} disabled={disabled}
    onOpen={() => { if (!data?.models.length) void load(true) }} onChange={onChange} />
}

export function AgentRuntimeModel({ runtime, model, onChange, reasoningEffort = '', onReasoningEffortChange = () => {}, serviceTier, onServiceTierChange = () => {}, children }: {
  runtime: AgentFields['runtime']; model: string; onChange: (model: string) => void; reasoningEffort?: string; onReasoningEffortChange?: (value: string) => void
  serviceTier?: ServiceTier; onServiceTierChange?: (value: ServiceTier) => void; children?: ReactNode
}) {
  const state = useRuntimeCatalog(runtime, model)
  const { data, currentModel, load } = state
  return <div className="fc-form-grid fc-runtime-fields">
    <div>{children}
      {runtime === 'codex_app_server' && <CodexSpeed model={state.error || state.loading ? undefined : currentModel}
        defaultTier={data?.default_service_tier} value={serviceTier} onChange={onServiceTierChange} />}
    </div>
    <div><label>模型<RuntimeModelSelect model={model} catalog={state}
      onChange={next => { onChange(next); if (runtime !== 'antigravity_cli') void load(true) }} /></label>
      <AgentReasoningEffort model={currentModel} defaultEffort={data?.default_reasoning_effort}
        value={reasoningEffort} onChange={onReasoningEffortChange} disabled={data?.status !== 'available' || !!state.error} />
      <div className="fc-catalog-actions">
        <small role="status">{state.loading ? data ? '正在更新模型列表…' : '正在加载模型列表…' : state.error || data?.detail}</small>
        <Button variant="outline" onClick={() => { void load(true) }} disabled={state.loading}>重试模型目录</Button>
      </div>
    </div>
  </div>
}
function AgentEditor({ profile, changed, close }: { profile?: AgentProfile; changed: () => Promise<unknown>; close: (createdId?: string) => void }) {
  const [fields, setFields] = useState<AgentFields>(profile ?? { name: '', description: ROLE_DESCRIPTIONS.researcher!, role: 'researcher', runtime: 'codex_app_server', model: '', enabled: true, agent_md: '', skills: [], prompts: [] })
  const { call } = usePanel(), runtimes = usePoll(() => call('GET runtime-profiles'), [])
  const [automaticMd, setAutomaticMd] = useState(() => !profile?.agent_md.trim() || profile.agent_md === defaultAgentMd(profile))
  const template = defaultAgentMd(fields)
  const agentMd = automaticMd ? template : fields.agent_md
  const presets = ROLES.filter(role => role !== 'orchestrator')
  const [custom, setCustom] = useState(() => !Object.hasOwn(ROLE_NAMES, fields.role))
  const reserved = custom && Object.hasOwn(ROLE_NAMES, fields.role.trim())
  const [automaticDescription, setAutomaticDescription] = useState(() => !fields.description ||
    Object.hasOwn(ROLE_DESCRIPTIONS, fields.role) && fields.description === ROLE_DESCRIPTIONS[fields.role])
  const [version, setVersion] = useState(profile?.version ?? 0), [notice, setNotice] = useState(''), [deleting, setDeleting] = useState(false)
  const action = useMutation(changed), master = profile?.id === 'orchestrator', core = master || profile?.id === 'planner'
  const update = <K extends keyof AgentFields>(key: K, value: AgentFields[K]) => { setFields(current => ({ ...current, [key]: value })); setNotice('') }
  function updateModel(model: string, runtime = fields.runtime) {
    setFields(current => ({ ...current, runtime, model, reasoning_effort: '', service_tier: runtime === 'codex_app_server' ? '' : undefined }))
    setNotice('')
  }
  function updateRole(role: string) {
    setFields(current => ({ ...current, role, description: automaticDescription
      ? (Object.hasOwn(ROLE_DESCRIPTIONS, role) ? ROLE_DESCRIPTIONS[role]! : '') : current.description }))
    setNotice('')
  }
  async function save(event: FormEvent) {
    event.preventDefault(); setNotice('')
    if (reserved || !fields.role.trim()) return
    const { id: _id, version: _version, ...body } = { ...fields, agent_md: agentMd } as AgentProfile
    const result = profile ? await action.mutate('PUT agent-profiles/:id', { id: profile.id, body: { ...body, expected_version: version } })
      : await action.mutate('POST agent-profiles', { body })
    if (result) { setVersion(result.version); setNotice('Agent 配置已保存。'); if (!profile) close(result.id) }
  }
  return <form className="fc-form" onSubmit={event => { void save(event) }}>
    <AgentAvatarEditor id={profile?.id} name={fields.name} />
    <fieldset className="fc-editor-fields" disabled={action.busy}><div className="fc-form-grid"><label>成员名称<Input required maxLength={120} value={fields.name} onChange={event => update('name', event.target.value)} /></label>
      <label>所属角色{core ? <Input disabled value={master ? '总控' : '规划'} /> :
        <Select value={custom ? '' : fields.role} disabled={action.busy}
          options={[
            ...presets.map(role => ({ value: role, label: roleName(role) })),
            ...(profile?.role === 'reporter' ? [{ value: 'reporter', label: `${roleName('reporter')}（旧版）` }] : []),
            { value: '', label: '自定义角色' },
          ]}
          onChange={next => { setCustom(!next); updateRole(next) }} />}</label></div>
    {!core && custom && <label>自定义角色名<Input required maxLength={120} value={fields.role} onChange={event => updateRole(event.target.value)} placeholder="例如 数据处理" /></label>}
    {reserved && <Message>该标识由系统角色保留，请选择预设或换一个角色名。</Message>}
    {fields.role === 'verifier' && <p className="fc-field-note">独立验收角色，受宿主只读核查与验收门禁约束</p>}
    <label>职责描述<textarea rows={3} maxLength={1000} value={fields.description} onChange={event => { setAutomaticDescription(false); update('description', event.target.value) }} /></label>
    {!core && <p className="fc-field-note">仅给总控选人参考，不会发给子 Agent；请简短说明擅长任务与边界</p>}
    <AgentRuntimeModel runtime={fields.runtime} model={fields.model} onChange={updateModel}
      reasoningEffort={fields.reasoning_effort} onReasoningEffortChange={value => update('reasoning_effort', value)}
      serviceTier={fields.service_tier} onServiceTierChange={value => update('service_tier', value)}>
      <label>运行时<Select value={fields.runtime} disabled={action.busy}
        options={(runtimes.data ?? RUNTIME_PROFILES).map(runtime => ({ value: runtime.id, label: runtime.label }))}
        onChange={next => updateModel('', next as AgentFields['runtime'])} /></label>
    </AgentRuntimeModel>
    {!isApiRuntime(fields.runtime) && !['codex_app_server', 'antigravity_cli', 'dsh'].includes(fields.runtime) && <Message>所选运行时的文本会话适配尚未接入。配置可以保存，自检会如实显示不可达。</Message>}
    {fields.runtime === 'dsh' && <Message>可担任总控、预设或自定义角色，使用 Harness 自带的文件、搜索、命令、网页读取和提问工具。工具按本次会话权限启用；网页搜索还需配置搜索服务。</Message>}
    {isApiRuntime(fields.runtime) && <Message>可担任总控、预设或自定义角色，使用 AGENTS 本地的文件、搜索、命令、网页读取和提问工具。所选模型需支持工具调用；工具按本次会话权限启用。API 模型暂未实现上下文压缩，长会话达到上限时需要新建会话并交接必要资料。</Message>}
    <label className="fc-checkbox"><input type="checkbox" checked={fields.enabled} disabled={core} onChange={event => update('enabled', event.target.checked)} />启用此 Agent</label>
    {master && <fieldset className="fc-text-entries"><legend>群聊展示文案</legend>
      <p className="fc-field-note">总控派发任务时在群聊显示这句话，点击消息可查看完整任务指令。</p>
      <label>派发任务遮罩文案<textarea required rows={2} maxLength={500} value={fields.chat_dispatch ?? DEFAULT_CHAT_DISPATCH}
        onChange={event => update('chat_dispatch', event.target.value)} /></label>
    </fieldset>}
    {!core && <fieldset className="fc-text-entries"><legend>群聊展示答复</legend>
      <p className="fc-field-note">开始执行时显示“收到”。以下文案用于群聊展示，点击消息可查看原文。</p>
      <label>答复1（执行成功）<textarea required rows={2} maxLength={500} value={(fields.chat_replies ?? DEFAULT_CHAT_REPLIES).success}
        onChange={event => update('chat_replies', { ...(fields.chat_replies ?? DEFAULT_CHAT_REPLIES), success: event.target.value })} /></label>
      <label>答复2（失败或受阻）<textarea required rows={2} maxLength={500} value={(fields.chat_replies ?? DEFAULT_CHAT_REPLIES).failure}
        onChange={event => update('chat_replies', { ...(fields.chat_replies ?? DEFAULT_CHAT_REPLIES), failure: event.target.value })} /></label>
    </fieldset>}
    <label>AGENTS.md<textarea className="fc-code-input" rows={8} maxLength={32000} value={agentMd} onChange={event => { setAutomaticMd(false); update('agent_md', event.target.value) }} /></label>
    {!core && <p className="fc-field-note">发给该子 Agent 自己执行时使用，不会发给总控</p>}
    <div className="fc-section-heading"><small>{agentMd === template ? '使用角色默认模板' : '已自定义内容'}</small>
      <Button type="button" variant="outline" onClick={() => { setAutomaticMd(true); setNotice('已恢复当前角色的默认 AGENTS.md。') }}>恢复角色默认模板</Button></div>
    <p className="fc-field-note">手动编辑后，切换角色或模型会保留你的内容。AGENTS.md、Skill 和 Prompt 用于新会话，已确认的执行配置保留原样。</p>
    <AgentSkillSelection ids={fields.skill_ids ?? []} setIds={value => update('skill_ids', value)} disabled={action.busy} />
    <TextEntries kind="Prompt" entries={fields.prompts} setEntries={value => update('prompts', value)} disabled={action.busy} />
    </fieldset>
    {notice && <Message>{notice}</Message>}{action.error && <Message error>{action.error}</Message>}
    <div className="fc-actions"><Button type="submit" variant="primary" disabled={action.busy || reserved || !fields.name.trim() || !fields.role.trim()}>{action.busy ? '正在保存…' : profile ? '保存 Agent 配置' : '创建子 Agent'}</Button><Button variant="outline" disabled={action.busy} onClick={() => close()}>{profile ? '收起' : '取消新建'}</Button>{profile && !core && <Button variant="outline" disabled={action.busy} icon={<Icon name="trash" />} onClick={() => setDeleting(true)}>删除子 Agent</Button>}</div>
    {deleting && profile && <div className="fc-delete-confirm" role="alert"><p>删除“{profile.name}”？此操作移除该 Agent 的配置，历史任务与自检记录会保留。</p><div className="fc-actions"><Button variant="outline" disabled={action.busy} onClick={() => setDeleting(false)}>保留 Agent</Button><Button variant="primary" disabled={action.busy} onClick={() => { void action.mutate('DELETE agent-profiles/:id', { id: profile.id, body: { expected_version: version } }).then(result => { if (result) close() }) }}>确认删除</Button></div></div>}
  </form>
}
export type AgentProfileData = ReturnType<typeof usePoll<AgentProfile[]>>
export function AgentProfilesSection({ profiles }: { profiles?: AgentProfileData }) {
  const { call } = usePanel()
  const local = usePoll(() => call('GET agent-profiles'), [call], profiles ? null : 5000)
  const { data, error, reload } = profiles ?? local
  const [expanded, setExpanded] = useState<string>(), [creating, setCreating] = useState(false)
  return <section className="fc-roles" aria-label="Agent 团队配置"><div className="fc-section-heading"><div><h3>按任务需要组建团队</h3><p>{data ? `${data.filter(agent => agent.role !== 'orchestrator' && agent.id !== 'planner').length} 个子 Agent · 同一角色可添加多名成员` : '正在读取 Agent…'}</p></div><Button variant="outline" icon={<Icon name="plus" />} onClick={() => { setExpanded(undefined); setCreating(!creating) }}>新建子 Agent</Button></div>
    {error && <Message error>{error.message}</Message>}
    <div className="fc-role-grid">{data?.map(agent => <div className={`fc-agent-card${expanded === agent.id ? ' is-selected' : ''}`} key={agent.id}>
      <button type="button" className="fc-profile-toggle" aria-expanded={expanded === agent.id} aria-controls={`agent-${agent.id}`} onClick={() => { setCreating(false); setExpanded(expanded === agent.id ? undefined : agent.id) }}><AgentAvatar agentId={agent.id} name={agent.name} size="card" /><strong>{agent.name}</strong><p>{agent.description || '暂无职责描述'}</p><small><b>{agent.id === 'planner' ? '规划' : roleName(agent.role)}</b> · Skill：{(agent.skill_ids?.length ?? 0) + agent.skills.length} 个已启用</small><span className="fc-profile-link">{agent.enabled ? '配置 Agent' : '已停用'}<Icon name={expanded === agent.id ? 'chevron-up' : 'chevron-down'} /></span></button>
    </div>)}</div>
    {creating && <section className="fc-card fc-agent-editor"><h3>新建子 Agent</h3><AgentEditor changed={reload} close={id => { setCreating(false); if (id) setExpanded(id) }} /></section>}
    {data?.filter(agent => agent.id === expanded).map(agent => <section className="fc-card fc-agent-editor" id={`agent-${agent.id}`} aria-label={`${agent.name}配置`} key={agent.id}><h3>{agent.name} · 配置</h3><AgentEditor profile={agent} changed={reload} close={() => setExpanded(undefined)} /></section>)}
  </section>
}
