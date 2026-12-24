/** Harness-wide preferences; network choices apply to new calls, LAN remains reserved. */
import { useState, type FormEvent } from 'react'
import { useBusyAttachments, usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import { Button, Input, Modal, Select } from './controls.tsx'
import { forgetDraftAttachment } from './composer-drafts.ts'
import { Message, useMutation } from './cluster-actions.tsx'
import { ThemeControl } from './theme.tsx'
import type { HarnessSettings, ProxySettings } from '../cluster/configuration-model.ts'
import STYLES from './fluent.css?raw'
import { PermissionSelect } from './workflow-permissions.tsx'
import { PERMISSION_MODES, permissionMode } from '../cluster/workflow-permissions.ts'
import { QQSettings } from './qq-settings.tsx'
import { AppUpdateSection, AppUpdateSettings, type useAppUpdate } from './update-settings.tsx'

function NetworkSettings({ initial, changed }: { initial: HarnessSettings; changed: () => Promise<unknown> }) {
  const [saved, setSaved] = useState(initial), [proxy, setProxy] = useState(initial.proxy), [port, setPort] = useState(String(initial.lan_port))
  const [permissions, setPermissions] = useState(permissionMode(initial.permission_mode))
  const [notice, setNotice] = useState(''), action = useMutation(changed)
  const update = (fields: Partial<ProxySettings>) => { setProxy(current => ({ ...current, ...fields })); setNotice('') }
  async function submit(event: FormEvent) {
    event.preventDefault(); setNotice('')
    const result = await action.mutate('PUT harness-settings', { body: { expected_version: saved.version, proxy, lan_port: Number(port), permission_mode: permissions } })
    if (result) { setSaved(result); setProxy(result.proxy); setPort(String(result.lan_port)); setNotice('设置已保存。操作权限用于新工作流，网络配置用于新的连接；局域网端口已预留。') }
  }
  return <form className="fc-form" onSubmit={event => { void submit(event) }}>
    <section className="fc-card"><h3>工作流操作权限</h3><p>新工作流默认使用此档位，总控与所有子 Agent 继承。已批准和运行中的工作流保持原有授权；计划确认与正式交付分别处理。</p>
      <PermissionSelect value={permissions} onChange={setPermissions} disabled={action.busy} />
      <p className="fc-field-note">{PERMISSION_MODES.find(item => item.id === permissions)!.description}</p>
    </section>
    <section className="fc-card"><h3>网络代理</h3><p>用于此 Harness 的后台模型 API 请求和新启动的运行时。运行中的会话保留启动时配置。</p>
      <fieldset className="fc-editor-fields" disabled={action.busy}>
        <label>代理方式<Select ariaLabel="代理方式" value={proxy.mode} disabled={action.busy}
          options={[{ value: 'environment', label: '继承后台环境' }, { value: 'direct', label: '直连' }, { value: 'manual', label: '手动代理' }]}
          onChange={mode => update({ mode: mode as ProxySettings['mode'] })} /></label>
        {proxy.mode === 'manual' && <><label>代理地址<Input type="url" required maxLength={2048} value={proxy.url} onChange={event => update({ url: event.target.value })} placeholder="http://127.0.0.1:7890" /></label>
          <label>不经过代理的地址<Input maxLength={2000} value={proxy.no_proxy} onChange={event => update({ no_proxy: event.target.value })} placeholder="localhost,127.0.0.1,::1" /></label>
          <p className="fc-field-note">支持 HTTP(S) 代理地址；HTTPS 目标通过代理隧道连接。绕过地址以逗号分隔，可填 *。</p></>}
      </fieldset>
    </section>
    <section className="fc-card"><h3>局域网通信</h3><p>预留管理端口，供后续局域网设备连接和控制使用。</p>
      <label>局域网通信端口<Input type="number" required min={1024} max={65535} step={1} value={port} disabled={action.busy} onChange={event => { setPort(event.target.value); setNotice('') }} /></label>
      <p className="fc-field-note">默认 4179，可设置 1024–65535。当前局域网服务尚未启用，保存仅预留端口；本机访问地址保持不变。</p>
    </section>
    {notice && <Message>{notice}</Message>}{action.error && <Message error>{action.error}</Message>}
    <div className="fc-actions"><Button variant="primary" type="submit" disabled={action.busy}>{action.busy ? '正在保存…' : '保存设置'}</Button></div>
  </form>
}
function DraftAttachments() {
  const { call } = usePanel(), busy = useBusyAttachments()
  const [open, setOpen] = useState(false), [offset, setOffset] = useState(0)
  const limit = 20
  const page = usePoll(async () => ({ ...await call('GET attachment-drafts', { query: { offset, limit } }), offset }), [open, offset], open ? 30000 : null)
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
  return <section className="fc-card"><h3>未发送附件</h3>
    <p>查看已上传但尚未发送的网页附件。关闭页面后，仍可在这里下载或移除工作台副本。</p>
    <Button variant="outline" aria-expanded={open} onClick={() => { setOpen(!open); setOffset(0) }}>{open ? '收起未发送附件' : '管理未发送附件'}</Button>
    {open && <>
      {page.error && <Message error>{page.error.message}</Message>}
      {!data && !page.error && <p role="status">正在读取附件…</p>}
      {data && <>
        <p>共 {data.total} 个未发送附件</p>
        <ul className="fc-attachments" aria-label="未发送附件">{data.items.map(file => <li key={file.id}>
          <span><strong>{file.name}</strong><small>{(file.bytes / 1024).toFixed(1)} KiB · {new Date(file.created_at).toLocaleString('zh-CN')}</small></span>
          <a href={'/orchestrator/api/attachments/' + encodeURIComponent(file.id) + '/content'} download={file.name}>下载原文件</a>
          <Button aria-label={'移除副本 ' + file.name} disabled={action.busy || busy.has(file.id)} onClick={() => setTarget(file)}>移除副本</Button>
        </li>)}</ul>
        <div className="fc-actions">{offset > 0 && <Button onClick={() => setOffset(offset - limit)}>上一页</Button>}
          {data.next_offset !== null && <Button onClick={() => setOffset(data.next_offset!)}>下一页</Button>}
          <Button onClick={() => void page.reload()}>刷新附件</Button>
        </div>
      </>}
    </>}
    <Modal open={!!target} title="移除未发送附件" className="fc-dialog" closeLabel="关闭" onClose={() => { if (!action.busy) setTarget(undefined) }}
      footer={<><Button disabled={action.busy} onClick={() => setTarget(undefined)}>保留</Button>
        <Button variant="primary" disabled={action.busy || !!target && busy.has(target.id)} onClick={() => void remove()}>确认移除副本</Button></>}>
      <p>移除“{target?.name}”的工作台副本？其他标签页中的草稿也将无法使用这份副本。你电脑上的源文件会保留。</p>
      {action.error && <Message error>{action.error}</Message>}
    </Modal>
  </section>
}
export function HarnessSettingsPage({ appUpdate }: { appUpdate?: ReturnType<typeof useAppUpdate> }) {
  const { call } = usePanel(), { data, error, reload } = usePoll(() => call('GET harness-settings'), [])
  return <><style>{STYLES}</style><div className="fc-workspace"><header className="fc-page-heading"><div><p className="fc-eyebrow">SETTINGS</p><h2>设置</h2><p>管理应用更新、工作流操作权限、外观、网络代理与局域网通信端口。</p></div></header>
    <section className="fc-card"><h3>外观</h3><p>选择当前浏览器的主题，自动保存并同步同源标签页。</p><ThemeControl /></section>
    {appUpdate ? <AppUpdateSection update={appUpdate} /> : <AppUpdateSettings />}
    <DraftAttachments />
    {error && <Message error>{error.message}</Message>}{!data && !error && <Message>正在读取设置…</Message>}
    {data && <NetworkSettings initial={data} changed={reload} />}
    <QQSettings />
  </div></>
}
