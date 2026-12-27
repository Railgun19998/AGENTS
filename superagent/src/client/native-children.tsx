/** Lifecycle receipts grouped by host attempt and child thread. No subtask text or tool arguments. */
import type { ClusterEvent } from '../cluster/model.ts'

const status = { running: '运行中', failed: '失败', completed: '已完成', cancelled: '已取消', unknown: '退出未确认' }
export function NativeChildren({ events }: { events?: ClusterEvent[] }) {
  const children = new Map<string, { latest: ClusterEvent; calls: Map<string, string> }>()
  for (const event of events ?? []) {
    if (event.type !== 'native.child') continue
    const { data } = event
    if (typeof data.child !== 'string' || typeof data.parent !== 'string') continue
    const id = JSON.stringify([data.scope_id, data.turn_id, data.assignment_id, data.parent, data.child])
    const entry = children.get(id) ?? { latest: event, calls: new Map<string, string>() }
    if (entry.latest.seq <= event.seq) entry.latest = event
    if (typeof data.tool_id === 'string' && typeof data.tool === 'string') entry.calls.set(data.tool_id, data.tool)
    children.set(id, entry)
  }
  if (!children.size) return null
  return <details className="fc-record-group"><summary>原生子运行（{children.size}）</summary>
    <ol>{[...children].map(([key, { latest, calls }]) => {
      const { data } = latest
      const usage = data.usage as { total_tokens?: number } | undefined
      return <li key={key}>
        <strong>{String(data.agent_id)} · {String(data.runtime)} · {status[data.status as keyof typeof status] ?? '未知'}</strong>
        <p>父线程 {String(data.parent)} → 子线程 {String(data.child)}</p>
        <p>{data.assignment_id ? '执行尝试 ' + String(data.assignment_id) : '回合 ' + String(data.turn_id)}
          {data.step_id ? ' · 步骤 ' + String(data.step_id) : ''} · {usage?.total_tokens ?? '未知'} Token</p>
        {!!calls.size && <p>工具回执（{calls.size}） · {[...calls.values()].join('、')}</p>}
        {Array.isArray(data.files) && !!data.files.length && <p>变更文件 · {data.files.join('、')}</p>}
      </li>
    })}</ol>
  </details>
}
