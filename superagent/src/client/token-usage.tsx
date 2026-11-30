/** Overall token consumption, grouped by provider rather than task or Agent. */
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import { useEffect, useRef, useState } from 'react'
import { tokenUsageCache } from './usage-cache.ts'
import type { TokenUsageReport } from '../cluster/token-usage.ts'

const number = (value: number) => value.toLocaleString('zh-CN')
export function TokenUsageSummary({ revision = 0, onData }: { revision?: number; onData?: (data: TokenUsageReport) => void }) {
  const { call } = usePanel()
  const [cached] = useState(tokenUsageCache.read), previousRevision = useRef(revision)
  const { data: latest, error: failure } = usePoll(async () => {
    const fresh = previousRevision.current !== revision
    previousRevision.current = revision
    const snapshot = await tokenUsageCache.load(() => call('GET token-usage'), fresh)
    if (snapshot.failed) throw new Error('Token usage unavailable')
    return snapshot.data!
  }, [call, revision], 15000)
  const data = latest ?? cached?.data, error = failure ?? (!latest && cached?.failed)
  useEffect(() => { if (data) onData?.(data) }, [data, onData])
  return <section className="fc-token-usage" aria-label="Token 消耗统计">
    <h3>Token 消耗</h3>
    {error && <p className="fc-usage-notice" role="status">{data ? '统计刷新失败，显示上次结果。' : '暂时无法读取消耗统计。'}</p>}
    {!data && !error && <p className="fc-usage-notice" role="status">正在读取消耗统计…</p>}
    {data && <>
      <div className="fc-token-totals"><div><small>今日</small><strong>{number(data.today.total_tokens)}</strong></div>
        <div><small>累计</small><strong>{number(data.cumulative.total_tokens)}</strong></div></div>
      {data.providers.length > 0 ? <table><thead><tr><th>模型提供商</th><th>今日</th><th>累计</th></tr></thead>
        <tbody>{data.providers.map(provider => <tr key={provider.id}><th scope="row">{provider.label}
          {provider.unreported_calls > 0 && <small>{provider.unreported_calls} 次调用用量未完整返回</small>}</th>
          <td>{number(provider.today.total_tokens)}</td><td>{number(provider.cumulative.total_tokens)}</td></tr>)}</tbody></table>
        : <p className="fc-usage-notice">暂无消耗记录，后续 AGENTS 调用将自动累计。</p>}
      <p className="fc-token-scope">仅统计启用后的 AGENTS 调用，包含对话、任务、自检和连接检查，按香港时间计日。未返回的用量不计入总数。</p>
      {data.started_at && <p className="fc-token-scope">首条记录：{new Date(data.started_at).toLocaleString('zh-CN', { timeZone: 'Asia/Hong_Kong', hour12: false })}</p>}
    </>}
  </section>
}
