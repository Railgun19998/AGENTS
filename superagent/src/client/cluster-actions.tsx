/** Shared cluster form actions retain their command key after uncertain failures. */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { usePanel } from './provider.tsx'
import { Button, Icon, Modal } from './controls.tsx'
import type { Conversation } from '../cluster/conversations.ts'
import { ApiError } from './api.ts'
import type { ApiRequest, ApiResponse } from '../app/api.ts'
import type { ClusterApi } from '../app/cluster-http.ts'
import { useTaskLive } from './task-live.tsx'
import { forgetConversationDraft } from './composer-drafts.ts'
import { forgetPages } from './page-cache.ts'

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
      // Deleting a chat can also remove its linked task, memory and meeting references.
      if (['DELETE conversations/:id', 'DELETE task-groups/:id', 'DELETE projects/:id', 'DELETE projects/:id/permanent',
        'POST projects/:id/restore'].includes(route) || route === 'POST meetings/:id' && result === null) forgetPages(call)
      accepted?.(result)
      // A failed refresh cannot turn an acknowledged command into an unsent request.
      try { await onChanged() } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
      return result
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); return undefined }
    finally { locked.current = false; setBusy(false) }
  }
  return { mutate, busy, error, clearError: () => setError('') }
}
export function Message({ children, error = false }: { children: ReactNode; error?: boolean }) {
  return <div className={`fc-info${error ? ' fc-error' : ''}`} role={error ? 'alert' : 'status'}><Icon name={error ? 'alert' : 'shield'} /><div>{children}</div></div>
}

/** Pin a fresh version for confirmation. Later polling must never silently change the target. */
export function useConversationDeletion(reload: () => Promise<void>, onDeleted: (id: string) => void) {
  const { call } = usePanel(), action = useMutation(reload)
  const [target, setTarget] = useState<Conversation>()
  const [confirmedVersion, setConfirmedVersion] = useState<Conversation>()
  const [error, setError] = useState('')
  const [attempted, setAttempted] = useState(false)
  useEffect(() => {
    if (!target) return
    let active = true
    void call('GET conversations').then(({ items }) => {
      if (!active) return
      const current = items.find(item => item.id === target.id)
      if (!current?.delete_token || current.project_id !== target.project_id) {
        setError('对话已移除或项目归属已变化，请关闭后重新选择。')
        void reload()
      } else setConfirmedVersion(current)
    }, failure => { if (active) setError(failure instanceof Error ? failure.message : '无法核对对话，请稍后重试。') })
    return () => { active = false }
  }, [call, reload, target])
  const close = () => { if (!action.busy) setTarget(undefined) }
  async function remove() {
    if (!confirmedVersion?.delete_token) return
    setAttempted(true)
    const result = await action.mutate('DELETE conversations/:id', {
      id: confirmedVersion.id, body: { expected_token: confirmedVersion.delete_token },
    }, ({ deleted }) => { forgetConversationDraft(call, deleted); setTarget(undefined); onDeleted(deleted) })
    if (!result) void reload()
  }
  const chat = confirmedVersion ?? target
  return {
    button: (item: Conversation) => item.delete_token && <button type="button" className="fc-conversation-delete"
      title="删除对话" aria-label={`删除对话：${item.title}`} disabled={action.busy}
      onClick={() => { setConfirmedVersion(undefined); setAttempted(false); setError(''); setTarget(item) }}><Icon name="trash" size={15} /></button>,
    dialog: <Modal open={!!target} title={chat?.project_id ? '删除项目对话' : '删除普通对话'} closeLabel="关闭" className="fc-dialog"
      onClose={close} footer={<><Button variant="outline" disabled={action.busy} onClick={close}>取消</Button>
        <Button variant="primary" disabled={!confirmedVersion || action.busy} onClick={() => { void remove() }}>{action.busy ? '正在删除…' : '确认删除'}</Button></>}>
      <p>删除“{chat?.title}”及其记忆？此操作无法撤销。</p>
      {chat?.project_id
        ? <p>将清除对话记录、专属附件副本、摘要和引用该对话的项目记忆。混合来源的条目也会移除。其他对话和项目目录中的文件会保留。</p>
        : <p>将清除这条对话的消息、专属附件副本、临时协作记录和本地记忆。其他对话、项目记忆和原始文件会保留。</p>}
      {(chat?.task_id || chat?.history_task_id) && <p>关联任务也会从任务中心移除，保留任务审计记录。</p>}
      {!confirmedVersion && !error && <p role="status">正在核对对话…</p>}
      {(error || attempted && action.error) && <Message error>{error || action.error}</Message>}
    </Modal>,
  }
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
      setError(failure instanceof Error ? failure.message : '取消请求尚未确认，请核对任务状态。'); void reload()
    } finally { locked.current = false; setBusy(false) }
  }
  return <><Button className={compact ? 'fc-composer-send fc-composer-stop' : undefined} variant={compact ? 'primary' : 'outline'}
    title="取消任务将撤销执行授权，不会生成正式交付记录" aria-label="取消任务并撤销执行授权，不会正式交付" disabled={busy || stopping} onClick={() => { void stop() }}
    icon={<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="3" width="10" height="10" rx="1" fill="currentColor" /></svg>}>
    <span className={compact ? 'fc-sr-only' : undefined}>{busy || stopping ? '正在取消…' : pending.current ? '重试取消任务' : '取消任务并撤销授权'}</span>
  </Button>{error && <Message error>{error}</Message>}</>
}
