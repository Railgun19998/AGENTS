/** QQ setup and delivery receipts share the local management boundary. */
import { useState } from 'react'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { Button, Input, Switch } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import type { QQConfig, QQStatus } from '../cluster/qq-model.ts'
import { qqDeliveryLabel } from '../cluster/qq-model.ts'
import STYLES from './qq-settings.css?raw'

const CONNECTION: Record<string, string> = { disabled: '已关闭', unavailable: '当前宿主未接入', unconfigured: '尚未配置凭证',
  connecting: '正在连接', connected: '已连接', reconnecting: '正在重连', error: '连接失败' }
const CAPABILITIES: Record<keyof QQStatus['capabilities'], string> = { authentication: '身份鉴权', c2c: '单聊事件', markdown: 'Markdown', keyboard: '按钮', proactive: '主动消息', reference: '引用索引', image_receive: '接收图片', image_send: '发送图片', file_receive: '接收文件', file_send: '发送文件' }
export function QQSettings() {
  const { call } = usePanel(), page = usePoll(() => call('GET qq-bot'), [], 3000)
  return <section aria-label="QQ 机器人" className="fc-qq-settings">
    <style>{STYLES}</style>
    <p>QQ 单聊使用现有总控会话。网页消息与后台进度保留在网页，待处理审批会推送到绑定账号。</p>
    {page.error && <Message error>{page.error.message}<Button variant="outline" onClick={() => void page.reload()}>重试</Button></Message>}
    {page.data ? <QQSettingsForm status={page.data} reload={page.reload} /> : !page.error && <Message>正在读取 QQ 配置…</Message>}
  </section>
}
function QQSettingsForm({ status, reload }: { status: QQStatus; reload: () => Promise<unknown> }) {
  const [draft, setDraft] = useState<QQConfig>(), [secret, setSecret] = useState('')
  const [savedVersion, setSavedVersion] = useState<number>()
  const config = status.config, current = draft ?? config
  const differs = (value: QQConfig) => value.enabled !== config.enabled || value.app_id !== config.app_id || value.sandbox !== config.sandbox
  const dirty = !!secret || differs(current)
  const conflict = current.version !== config.version
  const action = useMutation(reload)
  function change(fields: Partial<QQConfig>, nextSecret = secret) {
    const next = { ...current, ...fields }
    setDraft(nextSecret || differs(next) ? next : undefined)
    setSecret(nextSecret)
    setSavedVersion(undefined)
    action.clearError()
  }
  return <>
    <form className="fc-form" data-unsaved={dirty || undefined} aria-busy={action.busy} onSubmit={event => {
      event.preventDefault()
      if (conflict) return
      setSavedVersion(undefined)
      const { enabled, app_id, sandbox, version } = current
      void action.mutate('PUT qq-bot', { body: { enabled, app_id, sandbox, version, ...(secret ? { app_secret: secret } : {}) } })
        .then(result => {
          if (result) { setSecret(''); setDraft(undefined); setSavedVersion(result.config.version) }
        })
    }}>
      <fieldset className="fc-editor-fields" disabled={action.busy}>
        <div className="fc-qq-line">
          <strong>启用 QQ 机器人</strong>
          <Switch label="启用 QQ 机器人" checked={current.enabled} onChange={enabled => change({ enabled })} />
        </div>
        <div className="fc-qq-fields">
          <label>AppID<Input aria-label="QQ AppID" inputMode="numeric" value={current.app_id} onChange={event => change({ app_id: event.target.value })} autoComplete="off" placeholder="输入机器人 AppID" /></label>
          <label>AppSecret<Input aria-label="QQ AppSecret" type="password" value={secret} onChange={event => change({}, event.target.value)} autoComplete="new-password" placeholder={status.secret_configured ? '已保存，留空沿用' : '输入机器人 AppSecret'} /></label>
        </div>
        <div className="fc-qq-line">
          <span>使用 QQ 沙箱环境</span>
          <Switch label="使用 QQ 沙箱环境" checked={current.sandbox} onChange={sandbox => change({ sandbox })} />
        </div>
        {status.binding && (config.app_id !== current.app_id.trim() || config.sandbox !== current.sandbox) && <Message>更改 AppID 或沙箱环境后，需重新绑定 QQ 账号。</Message>}
        {conflict && <Message error>QQ 配置已在别处更新。<Button variant="outline" onClick={() => change(config, '')}>放弃修改并读取新设置</Button></Message>}
        <div className="fc-actions">
          {savedVersion === config.version && <span className="fc-field-note" role="status">QQ 配置已保存</span>}
          <Button type="submit" variant="primary" disabled={action.busy || conflict}>保存 QQ 配置</Button>
        </div>
      </fieldset>
    </form>
    {action.error && <Message error>{action.error}</Message>}
    <QQConnection key={config.version} status={status} action={action} />
  </>
}

function QQConnection({ status, action }: { status: QQStatus; action: ReturnType<typeof useMutation> }) {
  const [code, setCode] = useState<{ code: string; expires_at: string }>(), [unknownId, setUnknownId] = useState('')
  return <>
    <div className="fc-qq-binding">
      <div className="fc-qq-line">
        <strong>账号绑定</strong>
        <span className="fc-qq-status" role="status" data-connection={status.connection}>官方 WebSocket · {CONNECTION[status.connection] ?? status.connection}</span>
      </div>
      {status.error && <Message error>{status.error}</Message>}
      <p>{status.binding ? `已绑定账号 ${status.binding.account}` : '尚未绑定账号'}
        {status.binding?.target && <> · QQ 当前聊天：{status.binding.target.project} → {status.binding.target.title}</>}</p>
      <div className="fc-actions">
        <Button variant="outline" disabled={action.busy || !status.config.enabled} onClick={() => { void action.mutate('POST qq-bot/binding-code', { body: {} }).then(result => { if (result) setCode(result) }) }}>生成一次性绑定码</Button>
        {code && <Button disabled={action.busy} onClick={() => { void action.mutate('DELETE qq-bot/binding-code', { body: {} }).then(result => { if (result) setCode(undefined) }) }}>撤销绑定码</Button>}
        {status.binding && <Button disabled={action.busy} onClick={() => { void action.mutate('DELETE qq-bot/binding', { body: {} }).then(result => { if (result) setCode(undefined) }) }}>解除 QQ 绑定</Button>}
      </div>
      {code && <Message>在本人 QQ 与机器人单聊发送：<code>绑定 {code.code}</code><br />有效期至 {new Date(code.expires_at).toLocaleString('zh-CN', { hour12: false })}，只能使用一次。</Message>}
      <p>在 QQ 发送“帮助”“切换对话”“新建对话 [名称]”“列出项目”或“当前状态”。运行中可发送“引导 内容”或“排队 内容”。平台未开通按钮时可使用文字指令。</p>
    </div>
    <div className="fc-qq-details">
      <details><summary>接入能力</summary>
        <ul className="fc-qq-fields">{(Object.keys(CAPABILITIES) as (keyof typeof CAPABILITIES)[]).map(key => <li key={key}>
          <div className="fc-qq-line"><span>{CAPABILITIES[key]}</span><span className="fc-field-note">{status.capabilities[key] === 'available' ? '已验证可用' : status.capabilities[key] === 'unavailable' ? '当前不可用' : '尚未验证'}</span></div>
          {status.capability_details?.[key] && <small className="fc-field-note">{status.capability_details[key]}</small>}
        </li>)}</ul>
      </details>
      <details><summary>QQ 投递记录（最近 60 条）</summary>
        {!status.deliveries.length && <p>暂无投递记录</p>}
        <ul className="fc-qq-ledger">{status.deliveries.map(row => <li key={row.id}>
          <strong>{qqDeliveryLabel(row.state)}</strong> · {row.target?.title ?? '绑定与菜单'}
          <details><summary>查看内容与回执</summary><pre>{row.text}</pre>
            {row.parts.map((part, index) => <p key={index}>分片 {index + 1}：{qqDeliveryLabel(part.state)} · 尝试 {part.attempts} 次 {part.error}
              {part.fallback_error ? ` · 降级原因：${part.fallback_error}` : ''} {part.message_id ? `· QQ 消息 ${part.message_id}` : ''}</p>)}
          </details>
          {!row.approval_id && ['failed', 'unknown'].includes(row.state) && <Button variant="outline" size="sm" disabled={action.busy} onClick={() => {
            if (row.state === 'unknown') setUnknownId(row.id)
            else void action.mutate('POST qq-bot/deliveries/:id/resend', { id: row.id, body: {} })
          }}>重发此答复</Button>}
          {unknownId === row.id && <div role="alert"><p>原消息可能已经送达。确认重发可能使 QQ 收到重复内容。</p><Button disabled={action.busy} onClick={() => { void action.mutate('POST qq-bot/deliveries/:id/resend', { id: row.id, body: { confirm_unknown: true } }).then(result => { if (result) setUnknownId('') }) }}>确认可能重复并重发</Button><Button onClick={() => setUnknownId('')}>取消重发</Button></div>}
        </li>)}</ul>
      </details>
      <details><summary>QQ 接入记录</summary>
        {!status.records.length && <p>暂无接入记录</p>}
        <ul>{status.records.map((row, index) => <li key={index}>{new Date(row.at).toLocaleString('zh-CN')} · {row.text}</li>)}</ul>
      </details>
    </div>
  </>
}
