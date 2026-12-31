/** The index mounts only the selected editor. */
import { useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useBusyAttachments, usePoll } from './api.ts'
import { usePagePoll } from './page-cache.ts'
import { usePanel } from './provider.tsx'
import { Button, Icon, Input, Modal, Select } from './controls.tsx'
import { forgetDraftAttachment } from './composer-drafts.ts'
import { Message, useMutation } from './cluster-actions.tsx'
import { THEME_OPTIONS, useThemePreference } from './theme.tsx'
import { DEFAULT_RESIDENCY, type HarnessSettings, type ProxySettings } from '../cluster/configuration-model.ts'
import STYLES from './fluent.css?raw'
import MENU_STYLES from './harness-settings.css?raw'
import { PERMISSION_MODES, permissionLabel, permissionMode } from '../cluster/workflow-permissions.ts'
import { QQSettings } from './qq-settings.tsx'
import { AuxiliaryModelSettings } from './auxiliary-settings.tsx'
import { CollaborationEditor } from './collaboration-settings.tsx'
import { AppUpdateSection, useAppUpdate } from './update-settings.tsx'

const groups = [
  { name: '通用', items: [
    { id: 'theme', name: '外观', icon: 'appearance', hint: '选择工作台的显示主题', keywords: '浅色 深色 跟随系统 明暗 夜间 theme' },
    { id: 'attachments', name: '未发送附件', icon: 'paperclip', hint: '下载或移除草稿中的附件副本', keywords: '文件 图片 清理 上传' },
    { id: 'update', name: '应用更新', icon: 'refresh', hint: '检查新版本，管理更新源与镜像', keywords: '升级 热更新 github releases 补丁' },
  ] },
  { name: '模型与协作', items: [
    { id: 'residency', name: '运行时驻留', icon: 'session', hint: '设置空闲进程的保留时间和数量', keywords: '内存 会话 回收 空闲 运行时 进程' },
    { id: 'auxiliary', name: '辅助模型', icon: 'sparkles', hint: '为摘要翻译、标题生成和记忆整理指定模型', keywords: '思考强度 并发 回退 接口 语言' },
    { id: 'collaboration', name: '内部设置', icon: 'settings', hint: '工作项并发、成员提问次数和答疑等待时间', keywords: '问答 交流 全局 单任务 限额' },
    { id: 'permissions', name: '工作流操作权限', icon: 'shield', hint: '为未单独设置权限的项目和普通对话设置默认值', keywords: '项目 审批 批准 完全访问 沙箱' },
    { id: 'qq', name: 'QQ 机器人', icon: 'message', hint: '配置单聊接入、账号绑定与消息投递', keywords: '通知 推送 appid appsecret 回执' },
  ] },
  { name: '网络', items: [
    { id: 'proxy', name: '网络代理', icon: 'globe', hint: '设置模型请求和新运行时的连接方式', keywords: '直连 手动 环境 http proxy 绕过' },
    { id: 'lan', name: '局域网通信', icon: 'network', hint: '预留设备连接端口，服务尚未启用', keywords: 'lan 端口号' },
  ] },
] as const
type Entry = typeof groups[number]['items'][number]
export type SettingId = Entry['id']
const entries = groups.flatMap<Entry>(group => group.items)
const proxyOptions = [
  { value: 'environment', label: '继承后台环境' }, { value: 'direct', label: '直连' }, { value: 'manual', label: '手动代理' },
] as const

/** The workbench keeps its own update controller across navigation. */
export function HarnessSettingsPage() {
  const [active, setActive] = useState<SettingId>()
  return <SettingsMenu appUpdate={useAppUpdate(true)} active={active} onSelect={setActive} />
}

export function SettingsMenu({ appUpdate, active, onSelect }: {
  appUpdate: ReturnType<typeof useAppUpdate>; active?: SettingId; onSelect: (id?: SettingId) => void
}) {
  const { call } = usePanel()
  const { data, error, reload } = usePagePoll('settings', () => call('GET harness-settings'), [call])
  const { preference, choose } = useThemePreference()
  const [query, setQuery] = useState('')
  const prefix = useId()
  const selected = entries.find(item => item.id === active)
  const words = query.trim().toLowerCase().split(/\s+/)
  const version = appUpdate.page.data?.current_version
  const status: Partial<Record<SettingId, string>> = {
    theme: THEME_OPTIONS.find(item => item.value === preference)?.label,
    permissions: data && permissionLabel(data.permission_mode),
    proxy: proxyOptions.find(item => item.value === data?.proxy?.mode)?.label,
    lan: data && String(data.lan_port),
    update: appUpdate.waiting ? '正在更新…' : appUpdate.restart?.timedOut ? '验证超时' : appUpdate.checking ? '正在检查…'
      : appUpdate.check?.has_update ? '有新版本 ' + appUpdate.check.latest_tag : version && 'ver' + version,
  }
  const results = groups.map(group => ({
    name: group.name,
    items: group.items.filter(item => {
      const text = [group.name, item.name, item.hint, item.keywords, status[item.id]].join(' ').toLowerCase()
      return words.every(word => text.includes(word))
    }),
  })).filter(group => group.items.length)

  function editor(id: SettingId) {
    switch (id) {
      case 'theme': return <>
        <p>选择后立即生效，当前浏览器的其他工作台标签页也会同步。</p>
        <div className="fc-theme-choices" role="radiogroup" aria-label="外观主题">
          {THEME_OPTIONS.map(option => <label key={option.value}>
            <span className="fc-theme-sample" data-theme={option.value} aria-hidden="true"><i /><i /><i /></span>
            <span><input type="radio" name="theme" value={option.value} checked={option.value === preference}
              onChange={() => choose(option.value)} />{option.label}</span>
          </label>)}
        </div>
      </>
      case 'attachments': return <DraftAttachments />
      case 'update': return <AppUpdateSection update={appUpdate} />
      case 'auxiliary': return <AuxiliaryModelSettings />
      case 'collaboration': return <CollaborationEditor />
      case 'residency': return <ResidencyEditor />
      case 'qq': return <QQSettings />
      default: return <>
        {error && <Message error>{error.message}<Button variant="outline" onClick={() => void reload()}>重试</Button></Message>}
        {data ? <HarnessEditor kind={id} saved={data} reload={reload} /> : !error && <p role="status">正在读取设置…</p>}
      </>
    }
  }
  return <><style>{STYLES}{MENU_STYLES}</style>
    <div className="fc-workspace fc-settings">
      <header className="fc-settings-heading">
        <h2>设置</h2>
        <Input type="search" icon={<Icon name="search" />} aria-label="搜索设置" placeholder="搜索设置" value={query}
          onChange={event => setQuery(event.target.value)} />
      </header>
      {results.map(group => <section key={group.name} aria-label={group.name}>
        <h3>{group.name}</h3>
        <div className="fc-settings-list">
          {group.items.map(item => <button key={item.id} type="button" className="fc-setting" data-setting={item.id}
            aria-label={item.name} aria-describedby={prefix + item.id} aria-haspopup="dialog" aria-expanded={active === item.id}
            onClick={() => onSelect(item.id)}>
            <span className="fc-setting-icon"><Icon name={item.icon} size={19} /></span>
            <span className="fc-setting-copy">
              <strong>{item.name}</strong>
              <span className="fc-setting-description" id={prefix + item.id}>
                <small>{item.hint}</small>
                {status[item.id] && <span className="fc-setting-value" data-highlight={item.id === 'update' && !!appUpdate.check?.has_update}>
                  {status[item.id]}
                </span>}
              </span>
            </span>
            <Icon name="chevron-right" size={15} />
          </button>)}
        </div>
      </section>)}
      {!results.length && <div className="fc-settings-empty" role="status"><Icon name="search" size={28} />
        <p>没有匹配的设置</p><Button variant="outline" onClick={() => setQuery('')}>清空搜索</Button></div>}
    </div>
    {selected && <SettingDialog key={selected.id} entry={selected} close={() => onSelect(undefined)}>{editor(selected.id)}</SettingDialog>}
  </>
}

function SettingDialog({ entry, children, close }: { entry: Entry; children: ReactNode; close: () => void }) {
  const content = useRef<HTMLDivElement>(null)
  const [confirm, setConfirm] = useState(false)
  function dismiss() {
    if (content.current?.querySelector('form[aria-busy="true"]')) return
    if (content.current?.querySelector('form[data-unsaved]')) setConfirm(true)
    else close()
  }
  return <>
    <Modal open title={entry.name} className={'fc-dialog fc-settings-dialog is-' + entry.id} closeLabel="关闭" onClose={dismiss}>
      <div className="fc-settings-editor" ref={content}>{children}</div>
    </Modal>
    <Modal open={confirm} title="放弃未保存的修改？" className="fc-dialog fc-settings-confirm" closeLabel="关闭" onClose={() => setConfirm(false)}
      footer={<><Button variant="outline" onClick={() => setConfirm(false)}>继续编辑</Button>
        <Button variant="primary" onClick={close}>放弃修改</Button></>}>
      <p>关闭后将丢失对“{entry.name}”的修改。</p>
    </Modal>
  </>
}

/** All three editors share one revision. Pin the entire snapshot on first edit. */
function HarnessEditor({ kind, saved, reload }: {
  kind: 'proxy' | 'lan' | 'permissions'; saved: HarnessSettings; reload: () => Promise<void>
}) {
  const [draft, setDraft] = useState<HarnessSettings>()
  const [notice, setNotice] = useState('')
  const action = useMutation(reload)
  const settings = draft ?? saved
  const { proxy, lan_port, permission_mode, version } = settings
  const conflict = version !== saved.version
  function change(next?: Partial<HarnessSettings>) {
    setDraft(next ? { ...settings, ...next } : undefined)
    setNotice('')
    action.clearError()
  }
  function updateProxy(next: Partial<ProxySettings>) { change({ proxy: { ...proxy, ...next } }) }
  const dirty = lan_port !== saved.lan_port || permissionMode(permission_mode) !== permissionMode(saved.permission_mode)
    || proxy.mode !== saved.proxy.mode || proxy.url !== saved.proxy.url || proxy.no_proxy !== saved.proxy.no_proxy
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (conflict || !dirty) return
    setNotice('')
    const result = await action.mutate('PUT harness-settings', { body: {
      expected_version: version, proxy, lan_port, permission_mode: permissionMode(permission_mode),
    } })
    if (result) {
      setDraft(undefined)
      setNotice('设置已保存。' + (kind === 'permissions' ? '已有独立权限设置的项目保持不变。'
        : kind === 'proxy' ? '新的连接将使用此代理设置。' : '已预留端口，局域网服务尚未启用。'))
    }
  }
  return <form className="fc-form" data-unsaved={dirty || undefined} aria-busy={action.busy} onSubmit={submit}>
    <fieldset className="fc-editor-fields" disabled={action.busy}>
      {kind === 'permissions' && <>
        <p>未单独设置权限的项目和普通对话默认使用此权限。可在项目输入框中为所有 Agent 统一选择权限。已批准和运行中的工作流保留原授权。</p>
        <div className="fc-permission-choices" role="radiogroup" aria-label="新工作流默认权限">
          {PERMISSION_MODES.map(mode => <label key={mode.id}>
            <input type="radio" name="permission" aria-label={mode.label} value={mode.id}
              checked={permissionMode(permission_mode) === mode.id} onChange={() => change({ permission_mode: mode.id })} />
            <span><strong>{mode.label}</strong><small>{mode.description}</small></span>
          </label>)}
        </div>
      </>}
      {kind === 'proxy' && <>
        <p>代理用于后台模型 API 请求和新启动的运行时。运行中的会话保留启动时的配置。</p>
        <label>代理方式<Select ariaLabel="代理方式" value={proxy.mode} disabled={action.busy} options={proxyOptions}
          onChange={mode => updateProxy({ mode: mode as ProxySettings['mode'] })} /></label>
        {proxy.mode === 'manual' && <>
          <label>代理地址<Input type="url" required maxLength={2048} value={proxy.url}
            onChange={event => updateProxy({ url: event.target.value })} placeholder="http://127.0.0.1:7890" /></label>
          <label>不经过代理的地址<Input maxLength={2000} value={proxy.no_proxy}
            onChange={event => updateProxy({ no_proxy: event.target.value })} placeholder="localhost,127.0.0.1,::1" /></label>
          <p className="fc-field-note">支持 HTTP(S) 代理地址。绕过地址以逗号分隔，可填 *。</p>
        </>}
      </>}
      {kind === 'lan' && <>
        <p>保存仅预留管理端口，局域网服务尚未启用。本机访问地址保持不变。</p>
        <label>局域网通信端口<Input type="number" required min={1024} max={65535} step={1} value={lan_port || ''}
          onChange={event => change({ lan_port: Number(event.target.value) })} /></label>
        <p className="fc-field-note">默认 4179，可设置 1024–65535。</p>
      </>}
    </fieldset>
    {notice && <Message>{notice}</Message>}
    {action.error && <Message error>{action.error}</Message>}
    {conflict && <Message error>设置已在其他地方更新。<Button disabled={action.busy}
      onClick={() => change()}>放弃修改并读取新设置</Button></Message>}
    <div className="fc-actions fc-settings-actions">
      <Button variant="primary" type="submit" disabled={!dirty || conflict || action.busy}>{action.busy ? '正在保存…' : '保存设置'}</Button>
    </div>
  </form>
}

function ResidencyEditor() {
  const { call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET runtime-residency'), [call])
  const action = useMutation(reload)
  const [draft, setDraft] = useState<{ version: number; minutes: string; limit: string }>()
  const [saved, setSaved] = useState(false)
  if (!data) return error ? <Message error>{error.message}<Button onClick={() => void reload()}>重试</Button></Message>
    : <p role="status">正在读取设置…</p>
  const fields = draft ?? { version: data.version, minutes: String(+(data.idle_seconds / 60).toFixed(4)), limit: String(data.idle_limit) }
  const seconds = Math.round(Number(fields.minutes) * 60), limit = Number(fields.limit)
  const valid = !!fields.minutes && !!fields.limit && Number(fields.minutes) >= 0 && Number(fields.minutes) <= 1440
    && (seconds > 0 || Number(fields.minutes) === 0) && Number.isInteger(limit) && limit >= 0 && limit <= 64
  const dirty = !!draft && (!valid || seconds !== data.idle_seconds || limit !== data.idle_limit || data.source !== 'settings')
  const conflict = data.version !== fields.version
  function change(next?: Partial<typeof fields>) {
    setDraft(next ? { ...fields, ...next } : undefined)
    setSaved(false)
    action.clearError()
  }
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (conflict || !dirty || !valid) return
    const result = await action.mutate('PUT runtime-residency', { body: {
      expected_version: fields.version, idle_seconds: seconds, idle_limit: limit,
    } })
    if (result) { setDraft(undefined); setSaved(true) }
  }
  return <form className="fc-form" aria-busy={action.busy} data-unsaved={dirty || undefined} onSubmit={submit}>
    <fieldset className="fc-editor-fields" disabled={action.busy}>
      <p>保留近期使用的运行时进程可以减少重复启动及会话恢复的等待时间。增加驻留数量会占用更多系统资源。释放空闲进程不会主动删除原生会话历史。</p>
      <label>空闲进程保留时间（分钟）<Input type="number" required min={0} max={1440} step="any" value={fields.minutes}
        onChange={event => change({ minutes: event.target.value })} /></label>
      <p className="fc-field-note">0～1440 分钟，按秒保存。默认 15 分钟。</p>
      <label>最大空闲运行时数量（个）<Input type="number" required min={0} max={64} step={1} value={fields.limit}
        onChange={event => change({ limit: event.target.value })} /></label>
      <p className="fc-field-note">0～64 个，默认 4 个。任一项为 0 即关闭驻留。超过上限时优先释放最早空闲的进程，运行中的任务不受影响。</p>
      <p className="fc-field-note">当前使用{({ default: '默认值', environment: '环境变量', settings: '已保存的设置' })[data.source]}。保存后立即生效，优先级高于环境变量。未保存过的选项使用环境变量或默认值。</p>
    </fieldset>
    {error && <Message error>{error.message}<Button onClick={() => void reload()}>重试</Button></Message>}
    {saved && <Message>运行时驻留设置已保存。</Message>}
    {draft && !valid && <Message error>请输入范围内的时间和整数数量。保留时间为正时至少 1 秒。</Message>}
    {action.error && <Message error>{action.error}</Message>}
    {conflict && <Message error>设置已在其他地方更新。<Button disabled={action.busy}
      onClick={() => change()}>放弃修改并读取新设置</Button></Message>}
    <div className="fc-actions fc-settings-actions">
      <Button variant="outline" type="button" disabled={action.busy || conflict} onClick={() => change({
        minutes: String(DEFAULT_RESIDENCY.idle_seconds / 60), limit: String(DEFAULT_RESIDENCY.idle_limit),
      })}>恢复默认值</Button>
      <Button variant="primary" type="submit" disabled={!dirty || !valid || conflict || action.busy}>{action.busy ? '正在保存…' : '保存设置'}</Button>
    </div>
  </form>
}

function DraftAttachments() {
  const { call } = usePanel(), busy = useBusyAttachments()
  const [offset, setOffset] = useState(0)
  const limit = 20
  const page = usePoll(async () => ({ ...await call('GET attachment-drafts', { query: { offset, limit } }), offset }), [offset], 30000)
  const data = page.data?.offset === offset ? page.data : undefined
  const [target, setTarget] = useState<{ id: string; name: string }>()
  const action = useMutation(page.reload)
  const remove = async () => {
    if (!target || busy.has(target.id)) return
    const result = await action.mutate('DELETE attachments/:id', { id: target.id })
    if (result) {
      forgetDraftAttachment(call, result.deleted)
      setTarget(undefined)
      if (data?.items.length === 1 && offset > 0) setOffset(offset - limit)
    } else void page.reload()
  }
  return <section className="fc-settings-attachments">
    <p>这里保留了已上传但尚未发送的附件。移除副本不会删除电脑上的源文件。</p>
    {page.error && <Message error>{page.error.message}<Button variant="outline" onClick={() => void page.reload()}>重试</Button></Message>}
    {!data && !page.error && <p role="status">正在读取附件…</p>}
    {data && <>
      <div className="fc-section-heading"><strong>共 {data.total} 个未发送附件</strong>
        <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} onClick={() => void page.reload()}>刷新附件</Button>
      </div>
      <ul className="fc-attachments" aria-label="未发送附件">{data.items.map(file => <li key={file.id}>
        <span><strong>{file.name}</strong><small>{(file.bytes / 1024).toFixed(1)} KiB · {new Date(file.created_at).toLocaleString('zh-CN')}</small></span>
        <a href={'/orchestrator/api/attachments/' + encodeURIComponent(file.id) + '/content'} download={file.name}>下载原文件</a>
        <Button aria-label={'移除副本 ' + file.name} disabled={action.busy || busy.has(file.id)} onClick={() => setTarget(file)}>移除副本</Button>
      </li>)}</ul>
      {(offset > 0 || data.next_offset !== null) && <div className="fc-actions">{offset > 0 && <Button onClick={() => setOffset(offset - limit)}>上一页</Button>}
        {data.next_offset !== null && <Button onClick={() => setOffset(data.next_offset!)}>下一页</Button>}
      </div>}
    </>}
    <Modal open={!!target} title="移除未发送附件" className="fc-dialog fc-settings-confirm" closeLabel="关闭" onClose={() => { if (!action.busy) setTarget(undefined) }}
      footer={<><Button disabled={action.busy} onClick={() => setTarget(undefined)}>保留</Button>
        <Button variant="primary" disabled={action.busy || !!target && busy.has(target.id)} onClick={() => void remove()}>确认移除副本</Button></>}>
      <p>移除“{target?.name}”的工作台副本？其他标签页中的草稿也将无法使用这份副本。你电脑上的源文件会保留。</p>
      {action.error && <Message error>{action.error}</Message>}
    </Modal>
  </section>
}
