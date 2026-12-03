/** Official QQ REST and outbound WebSocket transport; never logs credentials or raw events. */
import type { QQButton, QQEvent, QQStatus } from './qq-model.ts'

export class QQApiError extends Error {
  constructor(readonly status: number, readonly code: number, readonly unknown = false) {
    super(unknown ? 'QQ 发送结果待核实，未自动重发。' : `QQ 接口失败（HTTP ${status}，错误码 ${code}）。`)
  }
}
export interface QQPort {
  send(user: string, text: string, seq: number, reply?: string, buttons?: QQButton[], markdown?: boolean): Promise<{ id: string; ref_idx?: string }>
  uploadImage?(user: string, data: string): Promise<{ file_info: string; ttl: number }>
  sendImage?(user: string, fileInfo: string, seq: number, reply?: string): Promise<{ id: string; ref_idx?: string }>
  uploadFile?(user: string, data: string, name: string): Promise<{ file_info: string; ttl: number }>
}
export class QQBot implements QQPort {
  private token?: { value: string; expires: number }
  private refreshing?: Promise<string>
  private socket?: WebSocket
  private heartbeat?: ReturnType<typeof setInterval>
  private retry?: ReturnType<typeof setTimeout>
  private watchdog?: ReturnType<typeof setTimeout>
  private stopped = true
  private ack = true
  private session?: string
  private sequence?: number
  private failures = 0
  private abort = new AbortController()
  constructor(readonly appId: string, private readonly secret: string, private readonly sandbox: boolean,
    private readonly event: (event: QQEvent) => void,
    private readonly report: (state: string, error?: string, capability?: keyof QQStatus['capabilities']) => void,
    private readonly request: typeof fetch = fetch) {}
  private async json(url: string, init: RequestInit, sending = false): Promise<Record<string, any>> {
    let response: Response
    try { response = await this.request(url, { ...init, redirect: 'error', signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(15000)]) }) }
    catch { throw new QQApiError(0, 0, sending) }
    let value: Record<string, any>
    try { value = await response.json() as Record<string, any> }
    catch { throw new QQApiError(response.status, 0, sending) }
    const code = Number(value.code ?? value.err_code ?? 0)
    if (!response.ok || code) throw new QQApiError(response.status, code, sending && response.status >= 500)
    return value
  }
  async accessToken(): Promise<string> {
    if (this.token && this.token.expires > Date.now()) return this.token.value
    if (this.refreshing) return this.refreshing
    this.refreshing = (async () => {
      const value = await this.json('https://bots.qq.com/app/getAppAccessToken', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ appId: this.appId, clientSecret: this.secret }) })
      const expires = Number(value.expires_in)
      if (typeof value.access_token !== 'string' || !value.access_token || !Number.isFinite(expires) || expires <= 0) throw new QQApiError(200, 0)
      this.token = { value: value.access_token, expires: Date.now() + Math.max(1, expires - Math.min(300, expires / 3)) * 1000 }
      this.report('connecting', undefined, 'authentication')
      return this.token.value
    })().finally(() => { this.refreshing = undefined })
    return this.refreshing
  }
  private async api(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST', sending = false) {
    const token = await this.accessToken()
    const value = await this.json(`https://${this.sandbox ? 'sandbox.' : ''}api.sgroup.qq.com${path}`, { method,
      headers: { Authorization: `QQBot ${token}`, 'X-Union-Appid': this.appId, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, sending).catch(error => {
        if (error instanceof QQApiError && (error.status === 401 || [11244, 11241].includes(error.code))) this.token = undefined
        throw error
      })
    return value
  }
  async send(user: string, text: string, seq: number, reply?: string, buttons?: QQButton[], markdown = true) {
    if (buttons && buttons.length > 25) throw new QQApiError(400, 40034029)
    const rows = [], columns = Math.max(2, Math.ceil((buttons?.length ?? 0) / 5))
    for (let i = 0; i < (buttons?.length ?? 0); i += columns) rows.push({ buttons: buttons!.slice(i, i + columns).map(button => ({ id: button.token,
      render_data: { label: button.label, visited_label: button.label, style: 1 },
      action: { type: 1, permission: { type: 0, specify_user_ids: [user] }, data: button.token, unsupport_tips: '请使用文字菜单' } })) })
    const keyboard = rows.length ? { content: { rows } } : undefined
    const result = await this.api(`/v2/users/${encodeURIComponent(user)}/messages`, {
      ...(markdown || keyboard ? { msg_type: 2, markdown: { content: text }, ...(keyboard ? { keyboard } : {}) } : { msg_type: 0, content: text }),
      msg_seq: seq, ...(reply ? { msg_id: reply } : {}),
    }, 'POST', true)
    if (typeof result.id !== 'string' || !result.id) throw new QQApiError(200, 0, true)
    return { id: result.id, ...(typeof result.ext_info?.ref_idx === 'string' ? { ref_idx: result.ext_info.ref_idx } : {}) }
  }
  async acknowledge(id: string): Promise<void> { await this.api(`/interactions/${encodeURIComponent(id)}`, { code: 0 }, 'PUT') }
  async uploadImage(user: string, data: string): Promise<{ file_info: string; ttl: number }> {
    const result = await this.api(`/v2/users/${encodeURIComponent(user)}/files`, { file_type: 1, srv_send_msg: false, file_data: data })
    if (typeof result.file_info !== 'string' || !result.file_info) throw new QQApiError(200, 0)
    return { file_info: result.file_info, ttl: Number(result.ttl) || 300 }
  }
  async uploadFile(user: string, data: string, name: string): Promise<{ file_info: string; ttl: number }> {
    const result = await this.api(`/v2/users/${encodeURIComponent(user)}/files`, { file_type: 4, srv_send_msg: false, file_data: data, file_name: name })
    if (typeof result.file_info !== 'string' || !result.file_info) throw new QQApiError(200, 0)
    return { file_info: result.file_info, ttl: Number(result.ttl) || 300 }
  }
  async sendImage(user: string, fileInfo: string, seq: number, reply?: string) {
    const result = await this.api(`/v2/users/${encodeURIComponent(user)}/messages`, { msg_type: 7, media: { file_info: fileInfo },
      msg_seq: seq, ...(reply ? { msg_id: reply } : {}) }, 'POST', true)
    if (typeof result.id !== 'string' || !result.id) throw new QQApiError(200, 0, true)
    return { id: result.id, ...(typeof result.ext_info?.ref_idx === 'string' ? { ref_idx: result.ext_info.ref_idx } : {}) }
  }
  start(): void { if (!this.stopped) return; this.stopped = false; void this.connect() }
  stop(): void {
    this.stopped = true; this.abort.abort(); clearInterval(this.heartbeat); clearTimeout(this.retry); clearTimeout(this.watchdog)
    this.socket?.close(); this.socket = undefined
  }
  private async connect(): Promise<void> {
    if (this.stopped) return
    try {
      this.report('connecting')
      const token = await this.accessToken(), gateway = await this.api('/gateway')
      if (this.stopped) return
      const address = new URL(String(gateway.url))
      if (address.protocol !== 'wss:' || !/(^|\.)qq\.com$/.test(address.hostname)) throw new Error('Invalid gateway')
      const socket = this.socket = new WebSocket(address)
      const send = (op: number, d: unknown) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op, d })) }
      this.watchdog = setTimeout(() => socket.close(), 30000)
      socket.onmessage = event => {
        if (this.stopped || this.socket !== socket) return
        try {
          const packet = JSON.parse(String(event.data))
          if (packet.op === 10) {
            const interval = Number(packet.d?.heartbeat_interval)
            if (!Number.isFinite(interval) || interval < 1000 || interval > 120000) { socket.close(); return }
            clearInterval(this.heartbeat); this.ack = true
            this.heartbeat = setInterval(() => {
              if (!this.ack) { socket.close(); return }
              this.ack = false; send(1, this.sequence ?? null)
            }, interval)
            if (this.session && this.sequence !== undefined) send(6, { token: `QQBot ${token}`, session_id: this.session, seq: this.sequence })
            else send(2, { token: `QQBot ${token}`, intents: (1 << 25) | (1 << 26), shard: [0, 1] })
          } else if (packet.op === 11) this.ack = true
          else if (packet.op === 1) send(1, this.sequence ?? null)
          else if (packet.op === 7 || packet.op === 9) {
            if (packet.op === 9 && packet.d !== true) { this.session = undefined; this.sequence = undefined }
            socket.close()
          } else if (packet.op === 0) {
            if (packet.t === 'READY' || packet.t === 'RESUMED') {
              this.session = packet.d?.session_id ?? this.session; this.failures = 0; clearTimeout(this.watchdog); this.report('connected')
            } else if (typeof packet.t === 'string' && packet.d && typeof packet.d === 'object') {
              this.event({ id: String(packet.id ?? packet.d.id ?? ''), type: packet.t, data: packet.d })
            }
            // Advance the resume cursor only after the synchronous durable consumer committed.
            if (Number.isSafeInteger(packet.s)) this.sequence = packet.s
          }
        } catch { this.report('error', 'QQ 事件处理失败，等待重连重放。'); socket.close() }
      }
      socket.onerror = () => { if (!this.stopped && this.socket === socket) this.report('error', 'QQ WebSocket 连接失败。'); socket.close() }
      socket.onclose = event => {
        if (this.socket !== socket) return
        clearInterval(this.heartbeat); clearTimeout(this.watchdog); this.socket = undefined
        if (this.stopped) return
        if ([4914, 4915].includes(event.code)) { this.report('unavailable', `QQ 网关拒绝连接（${event.code}），请核对账号传输权限。`); return }
        if ([4004, 4006, 4007, 4009].includes(event.code) || event.code >= 4900) { this.token = undefined; this.session = undefined; this.sequence = undefined }
        this.reconnect(event.code === 4008 ? 60000 : undefined)
      }
    } catch { if (!this.stopped) { this.report('error', 'QQ 鉴权或网关访问失败，请检查凭证、网络和平台权限。'); this.reconnect() } }
  }
  private reconnect(delay?: number): void {
    this.report('reconnecting')
    this.retry = setTimeout(() => { void this.connect() }, delay ?? Math.min(60000, 1000 * 2 ** Math.min(this.failures++, 6)))
  }
}

/** Only official reference indexes route a quote; quoted text is never interpreted as identity. */
export function qqIndex(data: Record<string, any>, name: 'msg_idx' | 'ref_msg_idx'): string | undefined {
  if (typeof data[name] === 'string' && data[name]) return data[name]
  const entry = Array.isArray(data.message_scene?.ext) ? data.message_scene.ext.find((part: unknown) => typeof part === 'string' && part.startsWith(name + '=')) : undefined
  return entry?.slice(name.length + 1) || undefined
}
