/** Durable QQ sends use Effects, independent of Ticket/Source outbox semantics. */
import type { Store } from '../app/store.ts'
import { Later, type Effects } from '../app/effects.ts'
import { family } from '../kv.ts'
import { QQApiError, type QQPort } from './qq-bot.ts'
import type { QQBinding, QQDelivery, QQCapability } from './qq-model.ts'
import { ClusterError } from './model.ts'
import { MAX_ATTACHMENT_BYTES, MAX_TASK_ATTACHMENT_BYTES, type ModelAttachment } from './attachment-model.ts'
import type { QQImageRef } from './qq-attachments.ts'

export const qqDeliveries = family<QQDelivery>('qq-delivery:')
export function qqText(text: string): string {
  return text.replace(/```(?:mermaid|agents-visual)[^\n]*\n[\s\S]*?```/g, '〔图表请在网页查看〕')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '〔图片：$1〕')
    .replace(/\[([^\]]+)\]\((?:file:|\/?[A-Za-z]:|\/)[^)]*\)/g, '$1〔文件请在网页查看〕')
}
export function qqParts(text: string, verbatim = false): QQDelivery['parts'] {
  const chars = Array.from(verbatim ? text : qqText(text)), parts: QQDelivery['parts'] = []
  for (let start = 0; start < chars.length; start += 1800) parts.push({ text: chars.slice(start, start + 1800).join(''), state: 'pending', attempts: 0 })
  return parts.length ? parts : [{ text: '〔无文字内容，请在网页查看〕', state: 'pending', attempts: 0 }]
}
/** Sends queued QQ reply parts and reuses attachment snapshots on retry. */
export class QQDeliveryQueue {
  private keyboardRejected = false
  private markdownRejected = false
  resetCapabilities(): void { this.keyboardRejected = false; this.markdownRejected = false }
  constructor(private readonly store: Store, private readonly effects: Effects,
    private readonly port: () => QQPort | undefined, private readonly binding: () => QQBinding | undefined,
    private readonly enabled: () => boolean, private readonly changed: (delivery: QQDelivery) => void = () => {},
    private readonly capability: (name: 'keyboard' | 'markdown' | 'proactive' | 'reference' | 'image_send' | 'file_send', state: QQCapability, detail?: string) => void = () => {},
    private readonly approvalValid: (id: string) => boolean = () => true,
    private readonly image: (row: QQDelivery, ref: QQImageRef, index: number) => Promise<ModelAttachment> = async () => { throw new Error('QQ 图片发送未接入。') }) {
    effects.handle('qq_send', async ({ id }) => this.send(id), { ordered: true, scope: () => 'qq', ready: () => enabled() && !!port(), retry: [60000, 120000], quiet: true })
  }
  recover(): void {
    for (const key of this.store.keys(qqDeliveries)) {
      const row = this.store.get(key)!
      if (row.parts.some(part => part.state === 'sending')) {
        for (const part of row.parts) if (part.state === 'sending') { part.state = 'unknown'; part.error = '宿主在发送过程中退出，结果待核实。' }
        this.save(row)
      }
    }
  }
  list(): QQDelivery[] { return this.store.keys(qqDeliveries).map(key => this.store.get(key)!).sort((a, b) => b.created_at.localeCompare(a.created_at)) }
  enqueue(input: Omit<QQDelivery, 'parts' | 'state' | 'created_at'>): QQDelivery {
    const previous = this.store.get(qqDeliveries(input.id))
    if (previous) return previous
    const row: QQDelivery = { ...input, state: 'pending', parts: [...qqParts(input.text, !!input.approval_id), ...(input.images ?? []).map(image => ({ text: image.kind === 'file' ? '〔答复文件〕' : '〔答复图片〕', state: 'pending' as const, attempts: 0, format: image.kind === 'file' ? 'file' as const : 'image' as const, image }))], created_at: new Date().toISOString() }
    row.parts.forEach((part, index) => { part.id = `${row.id}:part:${index}` })
    this.store.set(qqDeliveries(row.id), row); this.effects.enqueue('qq_send', row.id, { id: row.id }); this.changed(row)
    return row
  }
  private save(row: QQDelivery): void {
    const states = row.parts.map(part => part.state)
    row.state = states.includes('unknown') ? 'unknown' : states.includes('failed') ? 'failed' : states.includes('sending') ? 'sending'
      : states.includes('cancelled') ? 'cancelled' : states.every(state => state === 'sent') ? 'sent' : 'pending'
    this.store.set(qqDeliveries(row.id), row); this.changed(row)
  }
  cancel(): void {
    for (const row of this.list()) {
      for (const part of row.parts) if (part.state === 'pending') part.state = 'cancelled'
      this.save(row); this.effects.cancel('qq_send', row.id)
    }
  }
  resend(id: string, confirmUnknown: boolean): QQDelivery {
    const row = this.store.get(qqDeliveries(id)), binding = this.binding()
    if (!row || !binding || row.generation !== binding.generation || row.user !== binding.user) throw new ClusterError(409, 'qq_recipient_expired', '原接收账号已失效，不能重发。')
    if (row.approval_id) throw new ClusterError(409, 'qq_approval_resend', '审批卡片不能重发，请等待当前有效请求重新展示。')
    if (!this.enabled()) throw new ClusterError(409, 'qq_disabled', '请先启用 QQ 集成。')
    if (row.state === 'sending') throw new ClusterError(409, 'qq_sending', '消息正在发送。')
    if (row.state === 'unknown' && !confirmUnknown) throw new ClusterError(409, 'qq_unknown', '发送可能已成功，请明确确认可能重复后再重发。')
    for (const part of row.parts) if (['failed', 'unknown'].includes(part.state)) { part.state = 'pending'; part.seq = undefined; part.error = undefined }
    this.save(row); this.effects.enqueue('qq_send', id, { id }); return row
  }
  private valid(row: QQDelivery): boolean {
    const binding = this.binding()
    return !row.generation || !!binding && binding.generation === row.generation && binding.app_id === row.app_id && binding.user === row.user
  }
  private async send(id: string): Promise<void> {
    const row = this.store.get(qqDeliveries(id)), port = this.port()
    if (!row || !port) return
    if (['unknown', 'failed', 'cancelled', 'sent'].includes(row.state)) return
    for (const [index, part] of row.parts.entries()) {
      if (part.state === 'sent') continue
      if (!this.enabled()) throw new Later()
      if (row.approval_id && !this.approvalValid(row.approval_id)) { part.state = 'cancelled'; this.save(row); continue }
      if (!this.valid(row)) { part.state = 'cancelled'; this.save(row); continue }
      if (part.image) {
        try {
          if (!port.uploadImage || !port.sendImage || part.image.kind === 'file' && !port.uploadFile) throw new Error('当前 QQ 连接没有附件发送接口。')
          if (!part.image.file_info || (part.image.expires_at ?? 0) <= Date.now()) {
            const snapshot = await this.image(row, part.image, index)
            if (snapshot.bytes > MAX_ATTACHMENT_BYTES) throw new Error('QQ 单个附件超过 8 MiB。')
            if (part.image.kind !== 'file') part.image.attachment_id = snapshot.id
            part.image.bytes = snapshot.bytes
            if (row.parts.reduce((sum, part) => sum + (part.image?.bytes ?? 0), 0) > MAX_TASK_ATTACHMENT_BYTES) throw new Error('本次答复附件合计超过 24 MiB。')
            this.save(row)
            if (!this.enabled() || !this.valid(row)) { part.state = 'cancelled'; this.save(row); return }
            const uploaded = part.image.kind === 'file' ? await port.uploadFile!(row.user, snapshot.data, snapshot.name) : await port.uploadImage(row.user, snapshot.data)
            part.image.file_info = uploaded.file_info; part.image.expires_at = Date.now() + Math.max(1, uploaded.ttl - 30) * 1000; this.save(row)
          }
        } catch (error) {
          part.state = 'failed'; part.error = error instanceof QQApiError ? error.message : error instanceof Error ? error.message : '图片准备或上传失败。'
          this.capability(part.image.kind === 'file' ? 'file_send' : 'image_send', 'unknown', part.error); this.save(row); return
        }
        if (!this.enabled() || !this.valid(row)) { part.state = 'cancelled'; this.save(row); return }
      }
      const binding = this.binding()
      const budgetKey = 'qq-passive:' + row.app_id + ':' + row.user + ':' + row.reply_to
      const used = this.store.get<number>(budgetKey) ?? 0
      // Conservative defaults; authoritative platform errors remain visible rather than claiming unlimited quota.
      const inWindow = !!row.reply_to && !!row.received_at && Date.now() - Date.parse(row.received_at) < 240000
      if (part.active === undefined || part.seq === undefined || (!part.active && !inWindow)) {
        part.active = !inWindow || used >= 5
        if (part.active && (!binding || binding.proactive === false)) { part.state = 'failed'; part.error = '当前账号未允许主动消息，被动回复窗口或次数已用尽。'; this.save(row); return }
        const sequenceKey = part.active ? 'qq-active-sequence:' + row.app_id + ':' + row.user : budgetKey
        part.seq = (this.store.get<number>(sequenceKey) ?? 0) + 1
        this.store.set(sequenceKey, part.seq)
      }
      part.state = 'sending'; part.attempts++; this.save(row)
      try {
        if (this.keyboardRejected || this.markdownRejected) row.buttons = undefined
        let buttons = !row.approval_id || index === row.parts.length - 1 ? row.buttons : undefined
        part.format = part.image ? part.image.kind === 'file' ? 'file' : 'image' : this.markdownRejected ? 'text' : buttons?.length ? 'keyboard' : 'markdown'
        this.save(row)
        let receipt: { id: string; ref_idx?: string }
        for (;;) {
          try {
            const reply = part.active ? undefined : row.reply_to
            const replyKind = reply ? row.reply_kind : undefined
            receipt = part.image ? await port.sendImage!(row.user, part.image.file_info!, part.seq, reply, replyKind)
              : await port.send(row.user, part.text, part.seq, reply, buttons, part.format !== 'text', replyKind)
            break
          } catch (error) {
            if (part.image || !(error instanceof QQApiError) || error.unknown || error.status === 429 || error.status === 401 || error.status === 0 || error.status >= 500) throw error
            if (part.format !== 'keyboard' && !(part.format === 'markdown' && error.code === 40034090)) throw error
            // Explicit rejections can only move keyboard -> Markdown -> text; unknown results never resend.
            part.fallback_error = [part.fallback_error, error.message].filter(Boolean).join('；')
            if (part.format === 'keyboard') {
              row.buttons = undefined; buttons = undefined; this.keyboardRejected = true
              this.capability('keyboard', 'unknown', error.message + '；组合发送未通过，已移除按钮。')
            }
            if (error.code === 40034090) {
              this.markdownRejected = true; this.capability('markdown', 'unavailable', error.message)
              part.format = 'text'
            } else part.format = 'markdown'
            this.save(row)
          }
        }
        part.state = 'sent'; part.message_id = receipt.id; part.ref_idx = receipt.ref_idx; part.error = undefined
        if (part.format === 'keyboard') this.capability('keyboard', 'available')
        if (part.format === 'keyboard' || part.format === 'markdown') this.capability('markdown', 'available')
        if (part.image) this.capability(part.image.kind === 'file' ? 'file_send' : 'image_send', 'available')
        if (part.active) this.capability('proactive', 'available')
        if (receipt.ref_idx) this.capability('reference', 'available')
        this.save(row)
      } catch (error) {
        const api = error instanceof QQApiError ? error : new QQApiError(0, 0, true)
        part.error = api.message
        if (!api.unknown && (api.status === 429 || api.status === 401) && part.attempts < 4 && this.valid(row)) {
          part.state = 'pending'; this.save(row); throw new Later()
        }
        if (part.active && !api.unknown) this.capability('proactive', 'unknown', api.message + '；主动消息请求未通过。')
        part.state = api.unknown ? 'unknown' : 'failed'; this.save(row); return
      }
    }
  }
}
