/** QQ setup and delivery receipts share the local management boundary. */
import { useState } from 'react'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { Button } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import type { QQStatus } from '../cluster/qq-model.ts'
import { qqDeliveryLabel } from '../cluster/qq-model.ts'

const CONNECTION: Record<string, string> = { disabled: '已关闭', unavailable: '当前宿主未接入', unconfigured: '尚未配置凭证',
  connecting: '正在连接', connected: '已连接', reconnecting: '正在重连', error: '连接失败' }
const CAPABILITIES: Record<keyof QQStatus['capabilities'], string> = { authentication: '身份鉴权', c2c: '单聊事件', markdown: 'Markdown', keyboard: '按钮', proactive: '主动消息', reference: '引用索引', image_receive: '接收图片', image_send: '发送图片', file_receive: '接收文件', file_send: '发送文件' }
export function QQSettings() {
  const { call } = usePanel(), page = usePoll(() => call('GET qq-bot'), [], 3000)
  return <section aria-label="QQ 机器人" className="fc-card fc-qq-settings"><h3>QQ 机器人</h3>
    <p>QQ 单聊使用现有总控会话。网页消息与后台进度保留在网页，待处理审批会推送到绑定账号。</p>
    {page.error && <Message error>{page.error.message}</Message>}
    {page.data ? <QQSettingsForm key={page.data.config.version} status={page.data} reload={page.reload} /> : <Message>正在读取 QQ 配置…</Message>}
  </section>
}
function QQSettingsForm({ status, reload }: { status: QQStatus; reload: () => Promise<unknown> }) {
  const [enabled, setEnabled] = useState(status.config.enabled), [appId, setAppId] = useState(status.config.app_id)
  const [sandbox, setSandbox] = useState(status.config.sandbox), [secret, setSecret] = useState('')
  const [code, setCode] = useState<{ code: string; expires_at: string }>(), [unknownId, setUnknownId] = useState('')
  const action = useMutation(reload)
  return <>
    <form className="fc-form" onSubmit={event => {
      event.preventDefault()
      void action.mutate('PUT qq-bot', { body: { enabled, app_id: appId, sandbox, version: status.config.version, ...(secret ? { app_secret: secret } : {}) } })
        .then(result => { if (result) setSecret('') })
    }}>
      <label className="fc-checkbox"><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} />启用 QQ 机器人</label>
      <label>AppID<input aria-label="QQ AppID" inputMode="numeric" value={appId} onChange={event => setAppId(event.target.value)} autoComplete="off" /></label>
      <label>AppSecret<input aria-label="QQ AppSecret" type="password" value={secret} onChange={event => setSecret(event.target.value)} autoComplete="new-password" placeholder={status.secret_configured ? '已保存；留空沿用' : '输入机器人 AppSecret'} /></label>
      <label className="fc-checkbox"><input type="checkbox" checked={sandbox} onChange={event => setSandbox(event.target.checked)} />使用 QQ 沙箱环境</label>
      <Button type="submit" variant="primary" disabled={action.busy}>保存 QQ 配置</Button>
    </form>
    <p role="status">连接：{CONNECTION[status.connection] ?? status.connection} · 官方 WebSocket · {status.binding ? `已绑定账号 ${status.binding.account}` : '尚未绑定账号'}</p>
    {status.error && <Message error>{status.error}</Message>}
    <ul>{Object.entries(status.capabilities).map(([key, value]) => <li key={key}>{CAPABILITIES[key as keyof typeof CAPABILITIES]}：{value === 'available' ? '已验证可用' : value === 'unavailable' ? '当前不可用' : '尚未验证'}
      {status.capability_details?.[key as keyof typeof CAPABILITIES] && <small className="fc-field-note">{status.capability_details[key as keyof typeof CAPABILITIES]}</small>}</li>)}</ul>
    {status.binding?.target && <p>QQ 当前聊天：{status.binding.target.project} → {status.binding.target.title}</p>}
    <div className="fc-actions">
      <Button disabled={action.busy || !status.config.enabled} onClick={() => { void action.mutate('POST qq-bot/binding-code', { body: {} }).then(result => { if (result) setCode(result) }) }}>生成一次性绑定码</Button>
      {code && <Button disabled={action.busy} onClick={() => { void action.mutate('DELETE qq-bot/binding-code', { body: {} }).then(result => { if (result) setCode(undefined) }) }}>撤销绑定码</Button>}
      {status.binding && <Button disabled={action.busy} onClick={() => { void action.mutate('DELETE qq-bot/binding', { body: {} }).then(result => { if (result) setCode(undefined) }) }}>解除 QQ 绑定</Button>}
    </div>
    {code && <Message>在本人 QQ 与机器人单聊发送：<code style={{ overflowWrap: 'anywhere' }}>绑定 {code.code}</code><br />有效期至 {new Date(code.expires_at).toLocaleString('zh-CN', { hour12: false })}，只能使用一次。</Message>}
    {action.error && <Message error>{action.error}</Message>}
    <p>在 QQ 发送“帮助”“切换对话”“新建对话 [名称]”“列出项目”或“当前状态”；运行中可发送“引导 内容”或“排队 内容”。平台未开通按钮时可使用文字指令。</p>
    <details><summary>QQ 投递记录（最近 60 条）</summary>
      <ul className="fc-qq-ledger">{status.deliveries.map(row => <li key={row.id} style={{ overflowWrap: 'anywhere' }}>
        <strong>{qqDeliveryLabel(row.state)}</strong> · {row.target?.title ?? '绑定与菜单'}
        <details><summary>查看内容与回执</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{row.text}</pre>
          {row.parts.map((part, index) => <p key={index}>分片 {index + 1}：{qqDeliveryLabel(part.state)} · 尝试 {part.attempts} 次 {part.error}
            {part.fallback_error ? ` · 降级原因：${part.fallback_error}` : ''} {part.message_id ? `· QQ 消息 ${part.message_id}` : ''}</p>)}
        </details>
        {!row.approval_id && ['failed', 'unknown'].includes(row.state) && <Button disabled={action.busy} onClick={() => {
          if (row.state === 'unknown') setUnknownId(row.id)
          else void action.mutate('POST qq-bot/deliveries/:id/resend', { id: row.id, body: {} })
        }}>重发此答复</Button>}
        {unknownId === row.id && <div role="alert"><p>原消息可能已经送达。确认重发可能使 QQ 收到重复内容。</p><Button disabled={action.busy} onClick={() => { void action.mutate('POST qq-bot/deliveries/:id/resend', { id: row.id, body: { confirm_unknown: true } }).then(result => { if (result) setUnknownId('') }) }}>确认可能重复并重发</Button><Button onClick={() => setUnknownId('')}>取消重发</Button></div>}
      </li>)}</ul>
    </details>
    <details><summary>QQ 接入记录</summary><ul>{status.records.map((row, index) => <li key={index} style={{ overflowWrap: 'anywhere' }}>{new Date(row.at).toLocaleString('zh-CN')} · {row.text}</li>)}</ul></details>
  </>
}
