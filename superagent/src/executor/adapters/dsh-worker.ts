/** Private owned DSH host. Credentials arrive only over IPC, never argv/environment or saved configuration. */
import { DshInProcess } from './dsh-reasoner.ts'
import { dshPlugin } from './dsh-runtime.ts'
import { randomUUID } from 'node:crypto'

const abort = new AbortController()
let started = false
const send = (value: unknown) => { if (process.connected) process.send?.(value, () => {}) }
const requests = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
abort.signal.addEventListener('abort', () => { for (const pending of requests.values()) pending.reject(new Error('权限请求已取消')); requests.clear() })
process.on('message', async (message: any) => {
  if (message.type === 'request-response') {
    const pending = requests.get(message.id); requests.delete(message.id)
    if (message.error) pending?.reject(new Error('权限答复失败'))
    else pending?.resolve(message.value)
    return
  }
  if (message.type === 'cancel') { abort.abort(); return }
  if (message.type !== 'run' || started) return
  started = true
  let releaseProxy: (() => Promise<void>) | undefined
  try {
    const proxy = await dshPlugin('dsh-http-proxy')
    const launch = await dshPlugin('dsh-launch-environment')
    releaseProxy = await proxy.installProxyFromEnvironment(launch.createLaunchEnvironmentSnapshot([{ source: 'process', values: process.env }]), () => {})
    const adapter = new DshInProcess({ apiKey: () => message.key, sessionsDirectory: message.sessionsDirectory, timeout_ms: message.timeout_ms })
    const result = await adapter.run(message.role, message.input, message.schema, abort.signal,
      { ...message.configuration, on_token_usage: (usage: unknown) => send({ type: 'usage', usage }) },
      message.session ? { ...message.session, event: (event: string, data: unknown) => send({ type: 'event', event, data }),
        request: (method: string, params: Record<string, unknown>) => new Promise((resolve, reject) => {
          if (abort.signal.aborted) { reject(new Error('权限请求已取消')); return }
          const id = randomUUID(); requests.set(id, { resolve, reject }); send({ type: 'request', id, method, params })
        }) } : undefined)
    send({ type: 'result', result })
  } catch { send({ type: 'error' }) }
  finally { await releaseProxy?.(); if (process.connected) process.disconnect() }
})
process.once('disconnect', () => abort.abort())
