/** Shared cluster form actions retain their command key after uncertain failures. */
import { useRef, useState, type ReactNode } from 'react'
import { usePanel } from './provider.tsx'
import { Button, Icon } from './controls.tsx'
import { ApiError } from './api.ts'
import type { ApiRequest, ApiResponse } from '../app/api.ts'
import type { ClusterApi } from '../app/cluster-http.ts'
import { useTaskLive } from './task-live.tsx'

type MutationRoute = { [K in keyof ClusterApi]: K extends `GET ${string}` ? never : K }[keyof ClusterApi]
export function useMutation(onChanged: () => Promise<unknown>) {
  const { call } = usePanel()
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const pending = useRef<{ signature: string; key: string }>(), locked = useRef(false)
  async function mutate<K extends MutationRoute>(route: K, request: Omit<ApiRequest<K>, 'idempotency_key'>,
    accepted?: (result: ApiResponse<K>) => void, commandKey?: string): Promise<ApiResponse<K> | undefined> {
    if (locked.current) return
    const signature = JSON.stringify({ route, request })
    if (pending.current?.signature !== signature || commandKey && pending.current?.key !== commandKey) pending.current = { signature, key: commandKey ?? crypto.randomUUID() }
    locked.current = true; setBusy(true); setError('')
    try {
      const result = await call(route, { ...request, idempotency_key: pending.current.key } as ApiRequest<K>)
      pending.current = undefined
      accepted?.(result)
      // A failed refresh cannot turn an acknowledged command into an unsent request.
      try { await onChanged() } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
      return result
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); return undefined }
    finally { locked.current = false; setBusy(false) }
  }
  return { mutate, busy, error }
}
export function Message({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <div className={`fc-info${error ? ' fc-error' : ''}`} role={error ? 'alert' : 'status'}><Icon name={error ? 'alert' : 'shield'} /><div>{children}</div></div>
}

/** Stop is an explicit owner command; it never requires another model call or confirmation. */
export function StopTaskButton({ id, changed, compact = false }: { id: string; changed?: () => Promise<unknown>; compact?: boolean }) {
  const { call } = usePanel(), { data, reload } = useTaskLive(id)
  const [busy, setBusy] = useState(false), [error, setError] = useState('')
  const locked = useRef(false), pending = useRef<{ version: number; key: string }>()
  const stopping = data?.task.stage === 'cancelling'
  if (!data || ['completed', 'cancelled', 'self_checked', 'replied', 'awaiting_delivery_approval', 'delivering'].includes(data.task.stage)) return null
  async function stop() {
    if (locked.current || stopping) return
    locked.current = true; setBusy(true); setError('')
    try {
      if (!pending.current) {
        const latest = await call('GET task-groups/:id', { id })
        if (['cancelled', 'cancelling', 'completed'].includes(latest.task.stage)) { await reload(); await changed?.(); return }
        pending.current = { version: latest.task.version, key: crypto.randomUUID() }
      }
      await call('POST task-groups/:id/stop', { id, body: { expected_version: pending.current.version }, idempotency_key: pending.current.key })
      pending.current = undefined; await reload(); await changed?.()
    } catch (failure) {
      if (failure instanceof ApiError && failure.status > 0 && failure.status < 500) pending.current = undefined
      setError(failure instanceof Error ? failure.message : '终止请求未确认，请重试。'); void reload()
    } finally { locked.current = false; setBusy(false) }
  }
  return <><Button className={compact ? 'fc-composer-send fc-composer-stop' : undefined} variant={compact ? 'primary' : 'outline'}
    title="终止任务" aria-label="终止任务" disabled={busy || stopping} onClick={() => { void stop() }}
    icon={<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="1" fill="currentColor" /></svg>}>
    <span className={compact ? 'fc-sr-only' : undefined}>{busy || stopping ? '正在终止…' : pending.current ? '重试终止' : '终止任务'}</span>
  </Button>{error && <Message error>{error}</Message>}</>
}
