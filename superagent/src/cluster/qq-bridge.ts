/** One bound QQ owner routes into the existing master inbox; no independent bot model. */
import { traceInput } from './input-read-guard.ts'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { z } from 'zod'
import type { Store } from '../app/store.ts'
import { Later, type Effects } from '../app/effects.ts'
import type { EngineForCluster } from '../core/engine.ts'
import type { Orchestrator } from './orchestrator.ts'
import type { NativeDispatcher } from '../executor/dispatcher.ts'
import { ClusterError, type CommandIdentity, type TaskMessage } from './model.ts'
import { RuntimeSecrets } from './runtime-secrets.ts'
import { QQApiError, QQBot, qqIndex, type QQPort } from './qq-bot.ts'
import { QQDeliveryQueue, qqDeliveries } from './qq-delivery.ts'
import { QQApprovals } from './qq-approvals.ts'
import type { QQBinding, QQButton, QQConfig, QQDelivery, QQEvent, QQInbound, QQReplyContext, QQSource, QQStatus, QQTarget } from './qq-model.ts'
import type { ConversationMessage } from './conversations.ts'
import { saveConversationMessage } from './conversation-store.ts'
import { family } from '../kv.ts'
import { QQAttachments, type QQImageInput, type QQImageDownload, type QQImageRef } from './qq-attachments.ts'
import { readArtifact } from './visuals.ts'
import { taskSteering } from './steering.ts'
import { assistantMessages, getOutputInput } from './assistant-messages.ts'
import { ClusterSettings } from './configuration.ts'

const inbound = family<QQInbound>('qq-inbound:')
interface ImageInbox { row: QQInbound; text: string; images: QQImageInput[]; state: 'queued' | 'done' | 'failed' | 'cancelled' }
interface QQDraft { text: string; id: string; generation: string; images?: QQImageInput[]; delivery?: QQInbound['delivery'] }
interface InteractionInbox {
  app_id: string; user: string; generation: string; event: QQEvent
  state: 'pending' | 'done' | 'cancelled'; ack: 'pending' | 'sending' | 'sent' | 'failed' | 'unknown'
}
const interactions = family<InteractionInbox>('qq-interaction:')
const imageInbox = family<ImageInbox>('qq-image-inbox:')
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const configKey = 'qq-config', bindingKey = 'qq-binding', codeKey = 'qq-binding-code', menuKey = 'qq-menu', draftKey = 'qq-draft'
const configSchema = z.object({ enabled: z.boolean(), app_id: z.string().trim().regex(/^\d{1,30}$|^$/), sandbox: z.boolean(),
  version: z.number().int().nonnegative(), app_secret: z.string().min(1).max(512).regex(/^[A-Za-z0-9_\-+/=.]+$/).optional() }).strict()
interface Menu { id: string; generation: string; expires: number; page: number; targets: QQTarget[]; projects?: { id: string; name: string }[] }
interface Code { hash: string; app_id: string; expires: number; attempts: number }
export function emptyQQStatus(store: Store, secretsFile?: string): QQStatus {
  return { config: store.get<QQConfig>(configKey) ?? { enabled: false, app_id: '', sandbox: false, version: 0 },
    secret_configured: !!(secretsFile && new RuntimeSecrets(secretsFile).read('QQ_BOT_APP_SECRET')), connection: 'unavailable',
    capabilities: { authentication: 'unknown', c2c: 'unknown', markdown: 'unknown', keyboard: 'unknown', proactive: 'unknown', reference: 'unknown', image_receive: 'unknown', image_send: 'unknown', file_receive: 'unknown', file_send: 'unknown' }, deliveries: [], records: [] }
}
/** Routes QQ messages to conversations and queues replies with their archived attachments. */
export class QQBridge {
  readonly delivery: QQDeliveryQueue
  readonly approvals: QQApprovals
  readonly images: QQAttachments
  private bot?: QQBot
  private transport?: QQPort
  private timer?: ReturnType<typeof setInterval>
  private connection = 'disabled'
  private error?: string
  private closed = false
  private readonly ackFlights = new Map<string, Promise<void>>()
  private readonly capabilities: QQStatus['capabilities'] = { authentication: 'unknown', c2c: 'unknown', markdown: 'unknown', keyboard: 'unknown', proactive: 'unknown', reference: 'unknown', image_receive: 'unknown', image_send: 'unknown', file_receive: 'unknown', file_send: 'unknown' }
  private readonly capabilityDetails: NonNullable<QQStatus['capability_details']> = {}
  constructor(private readonly store: Store, private readonly engine: EngineForCluster, private readonly orchestrator: Orchestrator,
    private readonly effects: Effects, private readonly secretsFile?: string, native?: NativeDispatcher, private readonly owner = 'local-owner', imageDownload?: QQImageDownload) {
    this.images = new QQAttachments(store, owner, imageDownload)
    this.delivery = new QQDeliveryQueue(store, effects, () => this.transport, () => this.binding(), () => this.config().enabled && !this.closed,
      row => this.annotate(row), (name, state, detail) => { this.capabilities[name] = state; this.capabilityDetails[name] = detail },
      id => this.approvals.valid(id), (row, ref, index) => this.images.output(ref, row.target!, `qq-image-output:${row.id}:${index}`))
    this.approvals = new QQApprovals(store, engine, orchestrator, native, owner, (id, target, text, buttons, reply) => {
      const bound = this.binding()
      if (!bound) return
      this.delivery.enqueue({ id, app_id: bound.app_id, user: bound.user, generation: bound.generation, target, text, buttons, ...reply,
        ...(id.startsWith('approval:') ? { approval_id: id.split(':')[1] } : {}) })
    }, id => this.store.get(qqDeliveries(id))?.state === 'sent')
    effects.handle('qq_receive', async ({ id }) => this.receiveImages(id), { ordered: true, scope: payload => payload.scope,
      limit: () => 7, ready: () => this.config().enabled && !this.closed, quiet: true })
    effects.handle('qq_interaction', async ({ id }) => {
      const row = this.store.get(interactions(id))
      if (!row || row.state !== 'pending') return
      await (this.ackFlights.get(id) ?? this.confirmInteraction(id))
      if (this.closed) throw new Later()
      this.store.atomic(() => {
        const bound = this.binding()
        if (!this.config().enabled || this.config().app_id !== row.app_id || bound?.generation !== row.generation || bound.user !== row.user) row.state = 'cancelled'
        else { this.process(row.event, row.app_id); row.state = 'done' }
        // Reload ACK state written while awaiting the transport.
        this.store.set(interactions(id), { ...row, ack: this.store.get(interactions(id))!.ack })
      })
    }, { ordered: true, ready: () => this.config().enabled && !this.closed && !!this.transport, quiet: true })
  }
  config(): QQConfig { return this.store.get<QQConfig>(configKey) ?? { enabled: false, app_id: '', sandbox: false, version: 0 } }
  binding(): QQBinding | undefined { return this.store.get<QQBinding>(bindingKey) }
  status(): QQStatus {
    const bound = this.binding()
    return { ...emptyQQStatus(this.store, this.secretsFile), connection: this.connection, error: this.error, capabilities: { ...this.capabilities }, capability_details: { ...this.capabilityDetails },
      ...(bound ? { binding: { at: bound.at, account: '…' + bound.user.slice(-6), target: bound.target, proactive: bound.proactive } } : {}),
      deliveries: this.delivery.list().slice(0, 60).map(row => ({ ...row, user: '…' + row.user.slice(-6), generation: undefined,
        buttons: undefined, images: undefined, parts: row.parts.map(part => ({ ...part, image: part.image ? { attachment_id: part.image.attachment_id, artifact_id: part.image.artifact_id } : undefined })) })),
      records: this.store.get<QQStatus['records']>('qq-records') ?? [] }
  }
  save(input: unknown): QQStatus {
    const body = configSchema.parse(input), previous = this.config()
    if (body.version !== previous.version) throw new ClusterError(409, 'version_conflict', 'QQ 配置已变化，请刷新。')
    if (body.enabled && (!body.app_id || !(body.app_secret || this.status().secret_configured))) throw new ClusterError(400, 'qq_credentials', '请填写 AppID 与 AppSecret。')
    if (body.app_secret && !this.secretsFile) throw new ClusterError(503, 'qq_host_required', '当前宿主未配置项目密钥文件，请使用本机宿主。')
    let rollback: (() => void) | undefined
    try {
      if (body.app_secret) rollback = new RuntimeSecrets(this.secretsFile!).save('QQ_BOT_APP_SECRET', body.app_secret)
      this.store.atomic(() => {
        if (body.app_id !== previous.app_id || body.sandbox !== previous.sandbox) this.unbind()
        if (!body.enabled) { this.delivery.cancel(); this.cancelInputs(); this.approvals.revoke(); this.store.delete(codeKey) }
        this.store.set(configKey, { enabled: body.enabled, app_id: body.app_id, sandbox: body.sandbox, version: previous.version + 1 })
      })
    } catch (error) { rollback?.(); throw error }
    this.restart(); return this.status()
  }
  bindingCode(): { code: string; expires_at: string } {
    const config = this.config()
    if (!config.enabled || !config.app_id) throw new ClusterError(409, 'qq_disabled', '请先配置并启用 QQ 机器人。')
    const code = randomBytes(12).toString('hex'), expires = Date.now() + 600000
    this.store.set<Code>(codeKey, { hash: hash(code), expires, app_id: config.app_id, attempts: 0 })
    return { code, expires_at: new Date(expires).toISOString() }
  }
  revokeCode(): void { this.store.delete(codeKey) }
  private cancelInputs(): void {
    for (const key of this.store.keys(interactions)) {
      const row = this.store.get(key)!
      if (row.state === 'pending') { row.state = 'cancelled'; this.store.set(key, row); this.effects.cancel('qq_interaction', key.slice(interactions.prefix.length)) }
    }
    for (const key of this.store.keys(imageInbox)) {
      const row = this.store.get(key)!
      if (row.state === 'queued') { row.state = 'cancelled'; row.images = []; this.store.set(key, row); this.effects.cancel('qq_receive', row.row.id) }
    }
  }
  unbind(): void {
    this.store.atomic(() => {
      this.delivery.cancel(); this.approvals.revoke()
      this.cancelInputs()
      for (const key of [bindingKey, codeKey, menuKey, draftKey]) this.store.delete(key)
    })
    this.record('binding', '已解除账号绑定并取消旧账号待发送内容。')
  }
  start(port?: QQPort): void {
    this.closed = false; this.delivery.recover()
    for (const key of this.store.keys(interactions)) {
      const row = this.store.get(key)!
      if (row.ack === 'sending' && !this.ackFlights.has(key.slice(interactions.prefix.length))) {
        row.ack = 'unknown'; this.store.set(key, row)
        this.record('interaction_ack_error', '宿主在按钮确认期间退出，确认结果未知；保留原点击且不重复执行已处理审批。')
      }
    }
    if (port) { this.transport = port; this.connection = 'test'; return }
    this.restart(); this.timer ??= setInterval(() => { try { this.reconcile() } catch { this.error = 'QQ 状态同步失败，请查看会话与投递记录。' } }, 1000)
    this.timer.unref()
  }
  close(): void { this.closed = true; clearInterval(this.timer); this.timer = undefined; this.bot?.stop(); this.bot = undefined; this.transport = undefined; this.connection = 'disabled' }
  private restart(): void {
    this.bot?.stop(); this.bot = undefined; this.transport = undefined; this.error = undefined
    this.delivery.resetCapabilities()
    for (const key of Object.keys(this.capabilities) as (keyof QQStatus['capabilities'])[]) { this.capabilities[key] = 'unknown'; delete this.capabilityDetails[key] }
    const bound = this.binding()
    if (bound && bound.app_id === this.config().app_id) {
      this.capabilities.c2c = 'available'
      for (const row of this.delivery.list().filter(row => row.generation === bound.generation && row.app_id === bound.app_id).reverse()) {
        for (const part of row.parts) {
          if (part.fallback_error) {
            this.capabilities.keyboard = 'unknown'; this.capabilityDetails.keyboard = part.fallback_error
            if (part.fallback_error.includes('40034090')) { this.capabilities.markdown = 'unavailable'; this.capabilityDetails.markdown = part.fallback_error }
          }
          if (part.state === 'sent') {
            if (part.format === 'markdown' || part.format === 'keyboard') { this.capabilities.markdown = 'available'; delete this.capabilityDetails.markdown }
            if (part.format === 'keyboard') { this.capabilities.keyboard = 'available'; delete this.capabilityDetails.keyboard }
            if (part.format === 'image') this.capabilities.image_send = 'available'
            if (part.format === 'file') this.capabilities.file_send = 'available'
            if (part.ref_idx) this.capabilities.reference = 'available'
            if (part.active) this.capabilities.proactive = 'available'
          }
        }
      }
      if (bound.proactive === false) this.capabilities.proactive = 'unavailable'
      for (const key of this.store.keys(inbound)) {
        const row = this.store.get(key)!
        if (row.generation !== bound.generation) continue
        for (const id of row.attachment_ids ?? []) {
          const ref = this.store.db.prepare('SELECT value FROM cluster_attachment WHERE id=? AND owner=?').get(id, this.owner)
          if (ref) this.capabilities[JSON.parse(String(ref.value)).kind === 'image' ? 'image_receive' : 'file_receive'] = 'available'
        }
      }
    }
    const config = this.config(), secret = this.secretsFile && new RuntimeSecrets(this.secretsFile).read('QQ_BOT_APP_SECRET')
    if (!config.enabled || this.closed) { this.connection = 'disabled'; return }
    if (!secret) { this.connection = 'unconfigured'; return }
    this.bot = new QQBot(config.app_id, secret, config.sandbox, event => this.receive(event, config.app_id), (state, error, capability) => {
      if (state === 'interaction_received') { this.record(state, error ?? '收到按钮回调。'); return }
      if (capability) this.capabilities[capability] = 'available'
      else this.connection = state
      if (error) this.error = error
      if (state === 'connected') this.error = undefined
    }, undefined, new ClusterSettings(this.store, this.secretsFile).harness().proxy)
    this.transport = this.bot; this.bot.start()
  }
  private record(kind: string, text: string): void {
    const rows = this.store.get<QQStatus['records']>('qq-records') ?? []
    this.store.set('qq-records', [...rows, { at: new Date().toISOString(), kind, text }].slice(-100))
  }
  private targets(): QQTarget[] {
    return this.orchestrator.conversations.list(this.owner).filter(chat => {
      const project = chat.project_id && this.store.cluster.projects.get(chat.project_id)
      return !chat.project_id || !!project && !project.deleted_at && project.owner === this.owner
    }).map(chat => {
      const task = chat.task_id ? this.store.cluster.groups.get(chat.task_id) : undefined
      return { kind: task ? 'task' as const : 'chat' as const, id: task?.id ?? chat.id,
        title: chat.title + (task ? `〔${task.stage}〕` : ''), project_id: chat.project_id, project: chat.project_id ? this.store.cluster.projects.get(chat.project_id)!.name : '未分配项目' }
    })
  }
  private valid(target: QQTarget): boolean {
    if (!this.targets().some(item => item.id === target.id && item.kind === target.kind)) return false
    return target.kind !== 'task' || this.store.cluster.groups.get(target.id)?.stage !== 'cancelling'
  }
  private menu(binding: QQBinding, tasks = false, projects = false, project?: string): { text: string; buttons: QQButton[] } {
    const targets = this.targets().filter(target => (!tasks || target.kind === 'task') && (project === undefined || (target.project_id ?? '') === project))
    const menu: Menu = { id: randomBytes(12).toString('hex'), generation: binding.generation, expires: Date.now() + 600000, page: 0, targets,
      ...(projects ? { projects: [{ id: '', name: '未分配项目' }, ...this.store.cluster.projects.list().filter(item => item.owner === this.owner && !item.deleted_at).map(item => ({ id: item.id, name: item.name }))] } : {}) }
    this.store.set(menuKey, menu); return this.menuPage(menu)
  }
  private menuPage(menu: Menu): { text: string; buttons: QQButton[] } {
    const values = menu.projects?.map(project => `${project.name}〔${project.id || '未分配'}〕`) ?? menu.targets.map(target => `${target.project} · ${target.title} · ${target.kind === 'task' ? '任务群聊' : '普通聊天'}〔${target.id}〕`)
    const start = menu.page * 5, items = values.slice(start, start + 5)
    const buttons = items.map((_, i) => ({ label: '选择 ' + (start + i + 1), token: `菜单 ${menu.id} ${menu.page} ${start + i + 1}` }))
    if (start) buttons.push({ label: '上一页', token: `菜单 ${menu.id} ${menu.page} 上一页` })
    if (start + 5 < values.length) buttons.push({ label: '下一页', token: `菜单 ${menu.id} ${menu.page} 下一页` })
    return { text: `${menu.projects ? '请选择项目' : '请选择对话'}（第 ${menu.page + 1} 页）\n${items.map((value, i) => `${start + i + 1}. ${value}`).join('\n') || '暂无对话，发送“新建对话 [名称]”即可创建。'}\n发送“选择 N”或“下一页 / 上一页”；项目入口：“列出项目”；查看命令：“帮助”。`, buttons }
  }
  /** Called only by the authenticated official transport, never exposed as a local JSON endpoint. */
  receive(event: QQEvent, appId = this.config().app_id): void {
    if (event.type !== 'INTERACTION_CREATE') { this.process(event, appId); return }
    const reject = (reason: string) => { this.record('interaction_rejected', `按钮回调入口拒绝：${reason}。`) }
    if (this.closed || !this.config().enabled) return
    if (appId !== this.config().app_id) { reject('AppID不匹配'); return }
    if (!event.id || event.id.length > 2000) { reject('缺少有效事件编号'); return }
    const data = event.data, bound = this.binding(), user = data.user_openid ?? data.openid ?? data.data?.resolved?.user_id
    if (typeof user !== 'string' || !user || user.length > 200) { reject('缺少有效点击账号'); return }
    if (!bound || bound.user !== user || bound.app_id !== appId) { reject('点击账号与当前绑定不匹配'); return }
    if (data.group_openid || data.guild_id || data.group_member_openid || data.chat_type !== undefined && data.chat_type !== 2 || data.scene !== undefined && data.scene !== 'c2c') { reject('场景字段未通过单聊检查'); return }
    const id = hash(`${appId}:${user}:${event.type}:${event.id}`)
    if (this.store.get(interactions(id)) || this.store.get('qq-seen:' + id)) return
    const text = data.data?.resolved?.button_data ?? data.data?.resolved_value
    if (typeof text !== 'string' || !text.trim() || text.length > 16000) { reject('缺少有效按钮操作内容'); return }
    const accepted: QQEvent = { id: event.id, type: event.type, data: { user_openid: user,
      id: typeof data.id === 'string' ? data.id : event.id, timestamp: typeof data.timestamp === 'string' ? data.timestamp : new Date().toISOString(),
      data: { resolved: { button_data: text } } } }
    this.store.atomic(() => {
      this.store.set(interactions(id), { app_id: appId, user, generation: bound.generation, event: accepted, state: 'pending', ack: 'pending' })
      this.effects.enqueue('qq_interaction', id, { id })
      this.store.afterCommit(() => {
        const flight = this.confirmInteraction(id)
        this.ackFlights.set(id, flight)
        void flight.finally(() => this.ackFlights.delete(id)).catch(() => {})
      })
    })
  }
  private async confirmInteraction(id: string): Promise<void> {
    const row = this.store.get(interactions(id)), bound = this.binding()
    if (!row || row.ack !== 'pending' || bound?.generation !== row.generation || bound.user !== row.user) return
    const port = this.transport?.acknowledge ? this.transport : this.bot
    if (!port?.acknowledge) return
    row.ack = 'sending'; this.store.set(interactions(id), row)
    const at = Date.now(), interactionId = String(row.event.data.id).replace(/^INTERACTION_CREATE:/, '')
    try {
      await port.acknowledge(interactionId)
      row.ack = 'sent'; this.store.set(interactions(id), { ...this.store.get(interactions(id))!, ack: row.ack })
      this.record('interaction_ack', `按钮点击已确认（${interactionId}）；耗时 ${Date.now() - at} ms。`)
    } catch (error) {
      row.ack = error instanceof QQApiError && error.status > 0 ? 'failed' : 'unknown'; this.store.set(interactions(id), { ...this.store.get(interactions(id))!, ack: row.ack })
      const detail = error instanceof QQApiError ? error.message : '确认接口异常。'
      this.record('interaction_ack_error', `按钮回调确认失败（${interactionId}）：${detail} 审批结果独立保存，可发送“审批状态 <编号>”查询。`)
    }
  }
  private process(event: QQEvent, appId: string): void {
    if (this.closed || !this.config().enabled || appId !== this.config().app_id || !event.id) return
    if (!['C2C_MESSAGE_CREATE', 'INTERACTION_CREATE', 'C2C_MSG_REJECT', 'C2C_MSG_RECEIVE', 'FRIEND_DEL'].includes(event.type)) return
    const data = event.data
    const user = event.type === 'INTERACTION_CREATE'
      ? data.user_openid ?? data.openid ?? data.data?.resolved?.user_id
      : data.author?.user_openid ?? data.openid
    if (typeof user !== 'string' || !user || user.length > 200 || data.group_openid || data.guild_id || data.group_member_openid) return
    const externalId = event.type === 'C2C_MESSAGE_CREATE' ? String(data.id ?? '') : event.id
    if (!externalId || externalId.length > 2000) return
    const key = hash(`${appId}:${user}:${event.type}:${externalId}`)
    if (this.store.get('qq-seen:' + key)) return
    this.store.atomic(() => {
      const at = new Date().toISOString(), receivedAt = typeof data.timestamp === 'string' && Number.isFinite(Date.parse(data.timestamp))
        ? new Date(Math.min(Date.now(), Date.parse(data.timestamp))).toISOString() : at
      const bound = this.binding()
      const text = String(event.type === 'INTERACTION_CREATE' ? data.data?.resolved?.button_data ?? data.data?.resolved_value ?? '' : data.content ?? '').trim()
      const replyContext: QQReplyContext | undefined = event.type === 'INTERACTION_CREATE'
        ? { reply_to: externalId, reply_kind: 'event', received_at: receivedAt }
        : event.type === 'C2C_MESSAGE_CREATE' ? { reply_to: externalId, reply_kind: 'msg', received_at: receivedAt } : undefined
      const reply = (content: string, buttons?: QQButton[], target?: QQTarget) => {
        this.delivery.enqueue({ id: 'control:' + key, app_id: appId, user, generation: this.binding()?.user === user ? this.binding()!.generation : undefined,
          text: content, buttons, target, ...replyContext })
        this.record('control', content)
      }
      this.store.set('qq-seen:' + key, { at })
      if (event.type === 'C2C_MESSAGE_CREATE') this.capabilities.c2c = 'available'
      if (/^绑定\s+/.test(text)) {
        const code = this.store.get<Code>(codeKey)
        if (code) { code.attempts++; this.store.set(codeKey, code) }
        if (!code || code.attempts > 10 || code.expires < Date.now() || code.app_id !== appId || code.hash !== hash(text.slice(3).trim())) { reply('绑定码无效或已过期，请在本机网页生成新的绑定码。'); return }
        this.unbind(); this.store.set<QQBinding>(bindingKey, { app_id: appId, user, generation: randomUUID(), at, proactive: true })
        reply('绑定成功。' + this.menu(this.binding()!).text); return
      }
      if (!bound || bound.app_id !== appId || bound.user !== user) {
        if (event.type === 'C2C_MESSAGE_CREATE') reply('请先在本机 AGENTS 网页的“QQ 机器人”设置生成绑定码，再发送“绑定 <绑定码>”。')
        return
      }
      if (event.type === 'FRIEND_DEL') { this.unbind(); return }
      if (event.type === 'C2C_MSG_REJECT' || event.type === 'C2C_MSG_RECEIVE') {
        bound.proactive = event.type === 'C2C_MSG_RECEIVE'; this.store.set(bindingKey, bound); this.capabilities.proactive = bound.proactive ? 'available' : 'unavailable'; return
      }
      try {
        if (/^(允许|拒绝|回答|查看审批|审批状态)(\s|$)/.test(text)) { const response = this.approvals.respond(bound, text, replyContext); if (response) reply(response); return }
        if (['帮助', '/帮助', '/help'].includes(text)) {
          reply('远控命令：\n最近对话 / 切换对话 / 切换聊天\n切换任务\n列出项目 / 按项目查找\n选择 N / 切换 N / 进入项目 N\n下一页 / 上一页\n新建对话 [名称]\n当前状态 / 当前聊天\n审批状态 <编号>\n直接发消息会尝试引导正在工作的总控，无法引导时排队。\n引导 <内容> / 排队 <内容>\n命令由宿主处理，不调用聊天模型。'); return
        }
        if (['当前聊天', '当前状态', '/当前'].includes(text)) {
          const project = bound.project_id ? this.store.cluster.projects.get(bound.project_id)?.name ?? '项目已不可用' : bound.target?.project ?? '未分配项目'
          const current = bound.target && this.valid(bound.target) ? bound.target : undefined
          const targets = current ? taskSteering(this.store).view(current.id, this.owner).targets.filter(target => target.available) : []
          reply(`当前项目：${project}\n${current ? `当前聊天：${current.title}〔${current.id}〕（${current.kind === 'task' ? '任务群聊' : '普通聊天'}）\n运行状态：${targets.length ? targets.every(target => target.delivery === 'next_turn') ? '处理中；仅支持本轮结束后接收跟进' : '处理中，可发送引导' : '空闲或尚未登记活动轮次'}` : '还未选择对话。发送“切换对话”或“新建对话”。'}`); return
        }
        if (/^(?:新建对话|新建聊天|\/新建)(?:\s|$)/.test(text)) {
          const title = text.replace(/^(?:新建对话|新建聊天|\/新建)\s*/, '').trim()
          const page = this.orchestrator.conversations.create({ ...(title ? { title } : {}), project_id: bound.project_id ?? bound.target?.project_id },
            { actor: this.owner, idempotency_key: 'qq-create:' + key })
          bound.target = this.targets().find(target => target.id === page.conversation.id)!
          bound.project_id = bound.target.project_id; this.store.set(bindingKey, bound); this.store.delete(menuKey)
          reply(`已新建并切换到：${bound.target.project} → ${bound.target.title}〔${bound.target.id}〕。发送实际内容后开始聊天。`); return
        }
        if (['切换聊天', '切换对话', '最近对话', '切换任务', '按项目查找', '列出项目', '进入项目', '/对话', '/项目'].includes(text)) {
          const menu = this.menu(bound, text === '切换任务', ['按项目查找', '列出项目', '进入项目', '/项目'].includes(text)); reply(menu.text, menu.buttons); return
        }
        if (/^(菜单\s|选择\s|切换\s|进入项目\s|下一页$|上一页$)/.test(text)) {
          const menu = this.store.get<Menu>(menuKey), button = /^菜单 ([a-f0-9]+) (\d+) (\d+|下一页|上一页)$/.exec(text)
          if (!menu || menu.generation !== bound.generation || menu.expires < Date.now() || text.startsWith('菜单 ') && (!button || button[1] !== menu.id || Number(button[2]) !== menu.page)) { reply('菜单已过期，请发送“切换聊天”重新选择。'); return }
          if (text.startsWith('进入项目 ') && !menu.projects) { reply('请先发送“列出项目”，再发送“进入项目 N”。'); return }
          const action = button?.[3] ?? text.replace(/^(?:选择|切换|进入项目)\s+/, '')
          const total = (menu.projects ?? menu.targets).length
          if (action === '下一页' || action === '上一页') {
            menu.page = Math.max(0, Math.min(Math.max(0, Math.ceil(total / 5) - 1), menu.page + (action === '下一页' ? 1 : -1)))
            this.store.set(menuKey, menu); const result = this.menuPage(menu); reply(result.text, result.buttons); return
          }
          const index = Number(action) - 1
          if (!Number.isInteger(index) || index < menu.page * 5 || index >= Math.min(total, menu.page * 5 + 5)) { reply('请选择当前菜单中有效的编号。'); return }
          if (menu.projects) {
            const project = menu.projects[index]!
            const saved = project.id ? this.store.cluster.projects.get(project.id) : undefined
            if (project.id && (!saved || saved.deleted_at || saved.owner !== this.owner)) { reply('项目已不可用，请重新发送“列出项目”。'); return }
            bound.project_id = project.id || undefined; bound.target = undefined; this.store.set(bindingKey, bound)
            const result = this.menu(bound, false, false, project.id); reply(`已进入项目：${project.name}。\n${result.text}`, result.buttons); return
          }
          const target = menu.targets[index]!
          if (!this.valid(target)) { const result = this.menu(bound); reply('目标已不可用。\n' + result.text, result.buttons); return }
          bound.target = target; bound.project_id = target.project_id; this.store.set(bindingKey, bound); this.store.delete(menuKey)
          const draft = this.store.get<QQDraft>(draftKey)
          reply(`已切换到：${target.project} → ${target.title}；接下来发送的消息进入此对话。${draft ? '\n待发送草稿：' + draft.text.slice(0, 400) + '\n发送“发送草稿”确认，或“取消草稿”。' : ''}`); return
        }
        if (text === '取消草稿') { this.store.delete(draftKey); reply('已取消待发送草稿。'); return }
        let content = text, id = key, target = bound.target, delivery: QQInbound['delivery'] = 'auto', referenceIds: string[] = []
        const deliveryCommand = /^(引导|排队)\s+([\s\S]+)$/.exec(content)
        if (deliveryCommand) { delivery = deliveryCommand[1] === '引导' ? 'steer' : 'queue'; content = deliveryCommand[2]!.trim() }
        const files = [...(Array.isArray(data.attachments) ? data.attachments : []), ...(Array.isArray(data.msg_elements) ? data.msg_elements.flatMap((item: any) => Array.isArray(item.attachments) ? item.attachments : []) : [])]
        if (files.some(file => typeof file.url !== 'string' || typeof file.content_type !== 'string')) {
          reply('QQ 附件缺少下载地址或文件类型，请重新发送。'); return
        }
        let images: QQImageInput[] = [...new Map(files.map(file => [file.url, { url: file.url, content_type: file.content_type, filename: file.filename ?? file.file_name }])).values()]
        const reference = qqIndex(data, 'ref_msg_idx')
        if (reference || data.message_type === 103 || data.message_reference) {
          const linked = reference ? this.delivery.list().find(row => row.generation === bound.generation && row.user === user && row.parts.some(part => part.ref_idx === reference)) : undefined
          const messageId = typeof data.message_reference?.message_id === 'string' ? data.message_reference.message_id : undefined
          const original = this.store.keys(inbound).map(key => this.store.get(key)!).find(row => row.generation === bound.generation && row.app_id === appId && row.user === user
            && (reference && this.store.get<{ inbound_id: string }>('qq-reference:' + hash(`${bound.generation}:${reference}`))?.inbound_id === row.id || messageId && row.external_id === messageId))
          const quotedTarget = linked?.target ?? original?.target
          if (!quotedTarget || !this.valid(quotedTarget)) { reply('引用关系无法确认或原对话已不可用，请重新选择对话后发送。'); return }
          target = quotedTarget
          const linkedInput = original ?? (linked?.inbound_id ? this.store.get(inbound(linked.inbound_id)) : undefined)
          referenceIds = [...new Set([...(linkedInput?.attachment_ids ?? []), ...(linkedInput?.reference_attachment_ids ?? []),
            ...(linked?.parts ?? []).flatMap(part => part.image?.attachment_id ? [part.image.attachment_id] : [])])]
          if (referenceIds.length) this.store.cluster.attachments.bind(referenceIds, target.id, this.owner)
        }
        if (text === '发送草稿') {
          const draft = this.store.get<QQDraft>(draftKey)
          if (!draft || draft.generation !== bound.generation) { reply('没有待发送草稿。'); return }
          content = draft.text; id = draft.id; images = draft.images ?? []; delivery = draft.delivery ?? 'auto'
        }
        if (!content && images.length) content = '〔用户发送了附件，请查看附件内容〕'
        if (!content || content.length > 16000) { reply('支持 1–16000 字的文字消息及图片、PDF、DOCX、XLSX、PPTX、文本、代码、CSV 附件。'); return }
        if (!target || !this.valid(target)) {
          const existing = this.store.get(draftKey)
          if (!existing) this.store.set(draftKey, { text: content, id, generation: bound.generation, images, delivery })
          const result = this.menu(bound); reply((existing ? '已有一条未处理草稿，本条尚未提交。请先选择目标并处理原草稿，然后重新发送本条。' : '请先选择对话。已保留这条草稿，选择后需发送“发送草稿”确认。') + '\n' + result.text, result.buttons); return
        }
        const row: QQInbound = { id, app_id: appId, user, generation: bound.generation, external_id: externalId, at: receivedAt, target, message_id: '', reference_attachment_ids: referenceIds, delivery }
        const ownIndex = qqIndex(data, 'msg_idx')
        if (ownIndex) this.store.set('qq-reference:' + hash(`${bound.generation}:${ownIndex}`), { inbound_id: id })
        const queued = this.store.keys(imageInbox).some(key => { const entry = this.store.get(key)!; return entry.state === 'queued' && entry.row.target.id === target!.id && entry.row.target.kind === target!.kind })
        if (images.length || queued) {
          this.store.set(imageInbox(id), { row, text: content, images, state: 'queued' })
          traceInput(id, 'queued')
          this.effects.enqueue('qq_receive', id, { id, scope: row.target.kind + ':' + row.target.id })
        } else this.store.atomic(() => this.submit(row, content))
        if (text === '发送草稿') this.store.delete(draftKey)
      } catch (error) { reply(error instanceof ClusterError ? error.message : '操作未完成，请在网页查看当前状态后重试。') }
    })
  }
  private async receiveImages(id: string): Promise<void> {
    const entry = this.store.get(imageInbox(id))
    if (!entry || entry.state !== 'queued') return
    const alive = () => this.config().enabled && !this.closed && this.store.get(imageInbox(id))?.state === 'queued' && this.binding()?.generation === entry.row.generation && this.valid(entry.row.target)
    if (!alive()) { entry.state = 'cancelled'; this.store.set(imageInbox(id), entry); return }
    try {
      const ids = await this.images.receive(id, entry.images, alive)
      traceInput(id, 'saved')
      if (!alive()) { entry.state = 'cancelled'; this.store.set(imageInbox(id), entry); return }
      const results = this.store.get<{ name: string; id?: string; error?: string }[]>('qq-attachment-results:' + id) ?? []
      const failures = results.filter(file => file.error)
      this.store.atomic(() => {
        this.submit({ ...entry.row, attachment_ids: ids }, entry.text + (failures.length ? '\n附件保存失败（其他成功附件继续处理）：' + failures.map(file => file.name + '：' + file.error).join('；') : ''))
        entry.state = 'done'; this.store.set(imageInbox(id), entry)
        this.delivery.enqueue({ id: 'attachments-saved:' + id, app_id: entry.row.app_id, user: entry.row.user, generation: entry.row.generation,
          target: entry.row.target, reply_to: entry.row.external_id, received_at: entry.row.at,
          text: `附件已保存 ${ids.length}/${entry.images.length}。` + (failures.length ? '\n' + failures.map(file => file.name + '：保存失败，' + file.error).join('\n') : '') })
      })
      for (const id of ids) this.capabilities[this.store.cluster.attachments.read(id, this.owner).kind === 'image' ? 'image_receive' : 'file_receive'] = 'available'
    } catch (error) {
      if (!alive()) { entry.state = 'cancelled'; this.store.set(imageInbox(id), entry); return }
      const reason = error instanceof Error ? error.message : '附件接收失败。'
      this.store.atomic(() => {
        entry.state = 'failed'; this.store.set(imageInbox(id), entry)
        this.delivery.enqueue({ id: 'image-failed:' + id, app_id: entry.row.app_id, user: entry.row.user, generation: entry.row.generation,
          target: entry.row.target, reply_to: entry.row.external_id, received_at: entry.row.at, text: '本条附件消息未提交总控：' + reason + ' 请重新发送或在网页提交。' })
      })
      this.capabilityDetails[entry.images.some(file => !file.content_type?.startsWith('image/')) ? 'file_receive' : 'image_receive'] = reason
    }
  }
  private submit(row: QQInbound, text: string): void {
    if (this.store.get(inbound(row.id))) return
    const identity: CommandIdentity = { actor: this.owner, idempotency_key: 'qq-inbound:' + row.id }
    if (row.target.kind === 'chat') {
      const page = this.orchestrator.conversations.send(row.target.id, { text, attachment_ids: row.attachment_ids, reference_attachment_ids: row.reference_attachment_ids, delivery: row.delivery }, identity)
      const message = page.sent_message_id && this.store.get<ConversationMessage>('master-chat-message:' + row.target.id + ':' + page.sent_message_id)
      if (!message) throw new ClusterError(409, 'message_missing', '无法确认 QQ 消息对应的对话记录。')
      row.message_id = message.id
      saveConversationMessage(this.store, { ...message, qq: { inbound_id: row.id } })
    } else {
      const message = this.orchestrator.message(row.target.id, { text, attachment_ids: row.attachment_ids, reference_attachment_ids: row.reference_attachment_ids }, identity)
      row.message_id = message.id; this.orchestrator.markQQ(row.target.id, row.message_id, { inbound_id: row.id }, this.owner)
      if (row.delivery !== 'queue') {
        // QQ selects a task, never an individual worker. Keep the ordinary master inbox when no unique live master can receive it.
        const masters = taskSteering(this.store).view(row.target.id, this.owner).targets.filter(target => target.available && target.agent_id === 'orchestrator')
        const target = masters.length === 1 ? masters[0] : undefined
        if (target && (row.delivery === 'steer' || target.delivery !== 'next_turn'
          && this.orchestrator.queuedMessages(row.target.id, this.owner).items[0]?.id === message.id))
          this.store.afterCommit(() => { void this.orchestrator.steerMessage(row.target.id, message.id, { target_id: target.id },
          { actor: this.owner, idempotency_key: 'qq-steer:' + row.id }).catch(() => {}) })
      }
    }
    traceInput(row.id, 'submitted', row.message_id)
    this.store.set(inbound(row.id), row)
  }
  private message(row: QQInbound): ConversationMessage | TaskMessage | undefined {
    if (row.target.kind === 'chat') return this.store.get<ConversationMessage>('master-chat-message:' + row.target.id + ':' + row.message_id)
    const event = this.store.db.prepare("SELECT value FROM cluster_event WHERE group_id=? AND value ->> '$.type' LIKE 'conversation.%' AND value ->> '$.data.id'=? ORDER BY seq DESC LIMIT 1").get(row.target.id, row.message_id)
    return event ? JSON.parse(String(event.value)).data as TaskMessage : undefined
  }
  private annotate(delivery: QQDelivery): void {
    if (!delivery.inbound_id) return
    const row = this.store.get(inbound(delivery.inbound_id))
    if (!row) return
    const message = this.message(row)
    if (!message || message.qq?.delivery === delivery.state) return
    const qq: QQSource = { inbound_id: row.id, delivery: delivery.state }
    if (row.target.kind === 'chat') saveConversationMessage(this.store, { ...message as ConversationMessage, qq })
    else {
      const task = this.store.cluster.groups.get(row.target.id)
      if (task && !task.deleted_at && task.owner === this.owner) this.orchestrator.markQQ(row.target.id, row.message_id, qq, this.owner)
    }
  }
  reconcile(): void {
    if (!this.config().enabled || this.closed) return
    const bound = this.binding()
    if (!bound) return
    this.store.atomic(() => {
      // Take a stable snapshot before updating the pending index in this transaction.
      const waiting = this.store.db.prepare(`SELECT key,value FROM kv WHERE key GLOB 'qq-inbound:*'
        AND COALESCE(json_extract(value,'$.handled'),0)=0 AND json_extract(value,'$.generation')=? ORDER BY key`).all(bound.generation)
      for (const item of waiting) {
        const row = JSON.parse(String(item.value)) as QQInbound, key = String(item.key)
        const outputInput = getOutputInput(this.store, row.target.id, row.message_id)
        if (outputInput) {
          const outputs = assistantMessages(this.store, row.target.id, row.message_id)
          for (const output of outputs.filter(message => message.state === 'completed')) {
            const images = (output.blocks ?? []).flatMap<QQImageRef>(block => {
              if (block.error || block.type !== 'image' && block.type !== 'file') return []
              const artifact = block.artifact_id ?? (block.source.startsWith('artifact:') ? block.source.slice(9) : undefined)
              if (artifact) { const file = readArtifact(this.store, artifact, row.target.id, this.owner); return [{ artifact_id: artifact, kind: file.media_type.startsWith('image/') ? 'image' : 'file', name: file.name }] }
              return block.type === 'image' && /^https:\/\//.test(block.source) ? [{ kind: 'image', url: block.source }] : []
            })
            this.delivery.enqueue({ id: `assistant:${row.generation}:${row.target.kind}:${row.target.id}:${row.id}:${output.id}`,
              app_id: row.app_id, user: row.user, generation: row.generation, target: row.target, inbound_id: row.id,
              reply_to: row.external_id, received_at: row.at, text: output.text, images })
          }
          if (outputInput.state !== 'waiting') {
            if (!outputs.some(message => message.state === 'completed')) this.delivery.enqueue({ id: 'input-ended:' + row.id,
              app_id: row.app_id, user: row.user, generation: row.generation, target: row.target, inbound_id: row.id,
              reply_to: row.external_id, received_at: row.at, text: outputInput.state === 'unknown' ? '本次输入处理结果未知，请在网页核实；未自动重发。'
                : outputInput.state === 'cancelled' ? '本次输入所在轮次已取消。'
                : outputInput.receipt === 'delivered' ? '运行时已接收引导，没有生成与本次输入关联的独立答复。可在网页查看本轮消息。'
                : '本次输入所在轮次已结束，没有生成与本次输入关联的独立答复。' })
            row.handled = true; this.store.set(key, row)
          }
          continue
        }
        let message = this.message(row)
        if (!message || !['replied', 'failed', 'cancelled', 'unknown', 'withdrawn', 'steered'].includes(message.state)) continue
        if (message.state === 'steered' && row.target.kind === 'chat') {
          if (['pending', 'queued'].includes(message.steering?.state ?? '')) continue
          if (message.steering?.state === 'delivered') {
            const parentId = (message as ConversationMessage).steered_into
            const parent = parentId ? this.store.get<ConversationMessage>('master-chat-message:' + row.target.id + ':' + parentId) : undefined
            if (parent && ['running', 'queued'].includes(parent.state)) continue
            // Historical receipts have no explicit attribution. Never send a web parent's answer to QQ.
          }
        }
        const text = message.state === 'replied' ? message.reply ?? '〔本次无文字答复，请在网页查看〕'
          : `本次提问状态：${message.state}。${message.error ?? '请在网页查看处理记录。'}`
        const images = (message.blocks ?? []).flatMap<QQImageRef>(block => {
          if (block.error || block.type !== 'image' && block.type !== 'file') return []
          const artifact = block.artifact_id ?? (block.source.startsWith('artifact:') ? block.source.slice(9) : undefined)
          if (artifact) {
            const file = readArtifact(this.store, artifact, row.target.id, this.owner)
            return [{ artifact_id: artifact, kind: file.media_type.startsWith('image/') ? 'image' : 'file', name: file.name, bytes: file.bytes }]
          }
          return block.type === 'image' && /^https:\/\//.test(block.source) ? [{ kind: 'image', url: block.source }] : []
        })
        this.delivery.enqueue({ id: 'reply:' + row.id, app_id: row.app_id, user: row.user, generation: row.generation, target: row.target, images,
          inbound_id: row.id, reply_to: row.external_id, received_at: row.at, text: `${text}${message.blocks?.some(block => block.type !== 'image' && block.type !== 'file' && block.type !== 'markdown') ? '\n〔其他图表请在网页查看〕' : ''}` })
        row.handled = true; this.store.set(key, row)
      }
      this.approvals.reconcile(bound)
      const cards = this.store.db.prepare(`SELECT value FROM kv WHERE key GLOB 'qq-delivery:*'
        AND json_extract(value,'$.state')='pending' AND json_extract(value,'$.approval_id') IS NOT NULL`).all()
      for (const item of cards) {
        const row = JSON.parse(String(item.value)) as QQDelivery
        if (this.approvals.valid(row.approval_id!)) continue
        row.parts.forEach(part => { if (part.state === 'pending') part.state = 'cancelled' }); row.state = 'cancelled'; this.store.set(qqDeliveries(row.id), row)
      }
    })
  }
}
