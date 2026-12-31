/** Private owned DSH host. Credentials arrive only over IPC, never argv/environment or saved configuration. */
import { redactText } from '../../cluster/redaction.ts'
import { DshInProcess } from './dsh-reasoner.ts'
import { markHostEnvelope } from './host-envelope.ts'
import { dshPlugin } from './dsh-runtime.ts'
import { dshHostTools, dshWorkerCommand, dshWorkerPermissions } from './dsh-files.ts'
import { dshWorkerResource } from './resource-tools.ts'
import { randomUUID } from 'node:crypto'
import type { LiveTurn } from './codex-reasoner.ts'
import { finishWorker } from '../../infra/worker-reply.ts'
import { createProgressBroadcast, type ProgressBroadcast } from '../../cluster/progress-broadcast.ts'

/** Redact and bound display updates before crossing the child-process boundary. */
export function createDshWorkerProgress(send: (value: { type: 'progress'; update: ProgressBroadcast }) => void, key?: string) {
  return createProgressBroadcast(update => send({ type: 'progress', update }), { secrets: [key] })
}

let active: AbortController | undefined
if (process.send) process.on('message', async (message: any) => {
  if (message.type !== 'run' || active || !message.runId) return
  const abort = active = new AbortController()
  const runId = message.runId
  const send = (value: object) => {
    if (process.connected && active === abort) process.send?.({ ...value, runId }, () => {})
  }
  let turn: LiveTurn | undefined
  const requests = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  abort.signal.addEventListener('abort', () => { for (const pending of requests.values()) pending.reject(new Error('权限请求已取消')); requests.clear() })
  const receive = async (message: any) => {
    if (message.runId !== runId) return
    if (message.type === 'steer') {
      const receipt = { id: message.id, turn: { thread_id: message.turn?.thread_id, turn_id: message.turn?.turn_id } }
      if (!turn || abort.signal.aborted || turn.thread_id !== message.turn?.thread_id || turn.turn_id !== message.turn?.turn_id) {
        send({ ...receipt, type: 'steer-result', result: { state: 'rejected', code: 'turn_ended', message: '原 DSH 活动调用已结束。' } }); return
      }
      try {
        const { confirmation, late_confirmation, ...result } = await turn.steer(message.text, message.attachments,
          message.peer_question === true ? { original: message.text, peer_question: true } : undefined)
        send({ ...receipt, type: result.state === 'delivered' ? 'steer-confirmation' : 'steer-result', result })
        if (confirmation) void confirmation.then(result => send({ ...receipt, type: 'steer-confirmation', result }), () =>
          send({ ...receipt, type: 'steer-confirmation', result: { state: 'unknown', code: 'receipt_lost', message: 'DSH 未确认接收。' } }))
        if (late_confirmation) void late_confirmation.then(result => {
          if (result) send({ ...receipt, type: 'steer-confirmation', result })
        }, () => {})
      } catch { send({ ...receipt, type: 'steer-result', result: { state: 'unknown', code: 'receipt_lost', message: 'DSH 未确认接收本条补充输入。' } }) }
      return
    }
    if (message.type === 'request-response') {
      const pending = requests.get(message.id); requests.delete(message.id)
      if (message.error) pending?.reject(new Error('权限答复失败'))
      else pending?.resolve(message.value)
      return
    }
    if (message.type === 'cancel') { abort.abort(); return }
  }
  process.on('message', receive)
  let final: object = { type: 'error' }
  const progress = createDshWorkerProgress(send, message.key)
  let releaseProxy: (() => Promise<void>) | undefined
  try {
    const proxy = await dshPlugin('dsh-http-proxy')
    const launch = await dshPlugin('dsh-launch-environment')
    releaseProxy = await proxy.installProxyFromEnvironment(launch.createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]), () => {})
    // JSON IPC does not carry the host envelope symbol. Restore it only from the parent's explicit marker.
    const schema = message.hostEnvelope === true ? markHostEnvelope(message.schema) : message.schema
    let lastProgress = -Infinity
    let thread: string | undefined
    const request = (method: string, params: Record<string, unknown>) => new Promise((resolve, reject) => {
      if (abort.signal.aborted || active !== abort || !process.connected) { reject(new Error('权限请求已取消')); return }
      const id = randomUUID(); requests.set(id, { resolve, reject }); send({ type: 'request', id, method, params })
    })
    const adapter = new DshInProcess({ apiKey: () => message.key, sessionsDirectory: message.sessionsDirectory, timeout_ms: message.timeout_ms },
      message.peerText ? async (text, thread, id, replyOnly) => {
        if (text.length > 3000 || !/^@[^@\r\n]+$/u.test(text.trim())) return false
        return await request('agents/wait-peer', { text: redactText(text, { secrets: [message.key], maxLength: 3000 }), thread, id, replyOnly }) === true
      } : undefined)
    const result = await adapter.run(message.role, message.input, schema, abort.signal,
      { ...message.configuration,
        ask_user: message.askUser ? (questions: unknown) => request('item/tool/requestUserInput', { questions }) : undefined,
        on_progress: progress.push,
        ...(message.configuration?.visible_output ? { visible_output: { ...message.configuration.visible_output,
          emit: (action: unknown, source: unknown) => send({ type: 'visible-message', action, source }) } } : {}),
        ...(message.configuration?.text_session ? { text_session: { ...message.configuration.text_session, started: (id: string) => send({ type: 'text-session', id }) } } : {}),
        on_token_usage: (usage: unknown) => send({ type: 'usage', usage }) },
      message.session ? { ...message.session, event: (event: string, data: Record<string, unknown>, thread_id?: string) => {
          if (event === 'session.started' && typeof data.thread_id === 'string') thread = data.thread_id
          send({ type: 'event', event, data, thread_id })
        },
        dsh_files: message.session.dsh_files === true ? dshWorkerPermissions(request) : undefined,
        resource: message.session.resource === true
          ? dshWorkerResource(request, () => active === abort && !!process.connected && !abort.signal.aborted) : undefined,
        assertWork: () => {
          if (active !== abort || !process.connected || abort.signal.aborted) throw new Error('DSH 宿主连接已中断。')
        },
        host_tools: message.session.host_tools && { ...message.session.host_tools,
          execute: (name: string, args: unknown, callId: string, owner: string) => owner && owner === thread
            ? request('agents/host', { name, args, callId, thread }) : Promise.reject(new Error('DSH 宿主工具身份不匹配。')) },
        investigation_tools: message.session.investigation_tools && { ...message.session.investigation_tools,
          command: undefined,
          commandAsync: message.session.investigation_tools.command === true ? dshWorkerCommand(request) : undefined,
          dsh: message.session.investigation_tools.dsh === true ? dshWorkerPermissions(request) : undefined,
          execute: (name: string, args: unknown) => dshHostTools.has(name)
            ? request('agents/investigate', { name, args, owner: thread }) : Promise.reject(new Error('调查工具未获准。')) },
        activity: message.timedWorker ? (kind: string) => {
          if (kind === 'progress') {
            if (performance.now() - lastProgress < 1000) return
            lastProgress = performance.now()
          }
          send({ type: 'activity', kind })
        } : undefined,
        request } : undefined, live => {
          turn = live
          send({ type: 'turn', turn: live ? { thread_id: live.thread_id, turn_id: live.turn_id, delivery: live.delivery } : undefined })
        })
    progress.close()
    if (!requests.size && !abort.signal.aborted) final = { type: 'result', result,
      completedTool: message.session?.worker_tools?.succeeded === true && message.session.worker_tools.scope_id === message.session.scope_id }
  } catch { /* Only a fixed error category crosses IPC. */ }
  finally {
    progress.close()
    process.off('message', receive)
    abort.abort()
    try { await releaseProxy?.() } catch { final = { type: 'error' } }
    if (message.keep) send(final)
    else if (active === abort) finishWorker({ ...final, runId })
    active = undefined
  }
})
if (process.send) process.once('disconnect', () => active?.abort())

