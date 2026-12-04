/** QQ transport provenance stays outside model input and project memory. */
export type QQSendState = 'pending' | 'sending' | 'sent' | 'failed' | 'unknown' | 'cancelled'
export interface QQSource { inbound_id: string; delivery?: QQSendState }
export const qqDeliveryLabel = (state?: QQSendState) => state ? {
  pending: 'QQ 待发送', sending: 'QQ 正在发送', sent: 'QQ 已发送', failed: 'QQ 发送失败', unknown: 'QQ 结果待核实', cancelled: 'QQ 已取消发送',
}[state] : undefined
export interface QQTarget { kind: 'chat' | 'task'; id: string; title: string; project: string; project_id?: string }
export interface QQConfig { enabled: boolean; app_id: string; sandbox: boolean; version: number }
export interface QQSaveConfig extends QQConfig { app_secret?: string }
export interface QQBinding { app_id: string; user: string; generation: string; at: string; target?: QQTarget; project_id?: string; proactive?: boolean }
export interface QQInbound {
  id: string; app_id: string; user: string; generation: string; external_id: string; at: string
  target: QQTarget; message_id: string; handled?: boolean
  attachment_ids?: string[]
  reference_attachment_ids?: string[]; delivery?: 'auto' | 'queue' | 'steer'
}
export interface QQButton { label: string; token: string }
export type QQReplyKind = 'msg' | 'event'
export interface QQReplyContext { reply_to: string; reply_kind: QQReplyKind; received_at: string }
export interface QQDelivery {
  id: string; app_id: string; user: string; generation?: string; target?: QQTarget; inbound_id?: string; approval_id?: string
  reply_to?: string; reply_kind?: QQReplyKind; received_at?: string; text: string; buttons?: QQButton[]; created_at: string
  images?: import('./qq-attachments.ts').QQImageRef[]
  parts: { id?: string; text: string; state: QQSendState; attempts: number; seq?: number; active?: boolean; message_id?: string; ref_idx?: string; error?: string
    format?: 'text' | 'markdown' | 'keyboard' | 'image' | 'file'; fallback_error?: string; image?: import('./qq-attachments.ts').QQImageRef }[]
  state: QQSendState
}
export interface QQEvent { id: string; type: string; data: Record<string, any> }
export type QQCapability = 'unknown' | 'available' | 'unavailable'
export interface QQStatus {
  config: QQConfig; secret_configured: boolean; connection: string; error?: string
  capabilities: Record<'authentication' | 'c2c' | 'markdown' | 'keyboard' | 'proactive' | 'reference' | 'image_receive' | 'image_send' | 'file_receive' | 'file_send', QQCapability>
  capability_details?: Partial<Record<keyof QQStatus['capabilities'], string>>
  binding?: { at: string; account: string; target?: QQTarget; proactive?: boolean }
  deliveries: QQDelivery[]; records: { at: string; kind: string; text: string }[]
}
