/** Overall token consumption, grouped by provider rather than task or Agent. */
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import { useEffect, useRef, useState } from 'react'
import { tokenUsageCache } from './usage-cache.ts'
import type { TokenUsageReport } from '../cluster/token-usage.ts'

const number = (value: number) => value.toLocaleString('zh-CN')
function Breakdown({ counts, coverage }: { counts: TokenUsageReport['today']; coverage?: NonNullable<TokenUsageReport['breakdown_coverage']>['today'] }) {
  const detail = (field: 'cached_input_tokens' | 'reasoning_output_tokens') => counts[field] === undefined ? '未知'
    : `${number(counts[field]!)}${coverage?.[field] === 'complete' ? '' : '（部分覆盖）'}`
  return <div className="fc-token-breakdown">
    <div>缓存输入 <span>{detail('cached_input_tokens')}</span></div>
    <div>推理输出 <span>{detail('reasoning_output_tokens')}</span></div>
    {coverage?.cached_input_tokens === 'complete' && counts.cached_input_tokens !== undefined && counts.cached_input_tokens <= counts.input_tokens
      ? <div>未缓存输入 <span>{number(counts.input_tokens - counts.cached_input_tokens)}</span></div> : null}
  </div>
}

function UsageDetails({ record }: { record: Pick<TokenUsageReport, 'today' | 'cumulative' | 'breakdown_coverage'> }) {
  return <div className="fc-token-details">
    <b>今日</b><Breakdown counts={record.today} coverage={record.breakdown_coverage?.today} />
    <b>累计</b><Breakdown counts={record.cumulative} coverage={record.breakdown_coverage?.cumulative} />
  </div>
}

function ProviderRow({ provider }: { provider: TokenUsageReport['providers'][number] }) {
  const [expanded, setExpanded] = useState(false)
  return <tbody>
    <tr>
      <th scope="row"><button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {provider.label}
      </button></th>
      <td>{number(provider.today.total_tokens)}</td>
      <td>{number(provider.cumulative.total_tokens)}</td>
    </tr>
    {(expanded || provider.unreported_calls > 0) && <tr className="fc-token-extra"><td colSpan={3}>
      {provider.unreported_calls > 0 && <p>{provider.unreported_calls} 次调用用量未完整返回</p>}
      {expanded && <UsageDetails record={provider} />}
    </td></tr>}
  </tbody>
}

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
    {error && <p className="fc-usage-notice" role="status">{data ? '统计刷新失败，显示上次结果。' : '暂时无法读取消耗统计。'}</p>}
    {!data && !error && <p className="fc-usage-notice" role="status">正在读取消耗统计…</p>}
    {data && <>
      <div className="fc-token-totals">
        <div className="fc-token-metrics">
          <div>今日<strong>{number(data.today.total_tokens)}</strong></div>
          <div>累计<strong>{number(data.cumulative.total_tokens)}</strong></div>
        </div>
        <details><summary>消耗明细</summary><UsageDetails record={data} /></details>
      </div>
      {data.providers.length > 0 ? <table><thead><tr><th>模型提供商</th><th>今日</th><th>累计</th></tr></thead>
        {data.providers.map(provider => <ProviderRow key={provider.id} provider={provider} />)}</table>
        : <p className="fc-usage-notice">暂无消耗记录，后续 AGENTS 调用将自动累计。</p>}
      <details><summary>统计说明</summary>
        <p className="fc-token-scope">仅统计启用后的 AGENTS 调用，包含对话、任务、自检和连接检查，按香港时间计日。未返回的用量不计入总数。</p>
        <p className="fc-token-scope">缓存输入已包含在输入内，推理输出已包含在输出内，不重复计入总量。分项未知或覆盖不完整时不推算差额。</p>
        {data.started_at && <p className="fc-token-scope">首条记录：{new Date(data.started_at).toLocaleString('zh-CN', { timeZone: 'Asia/Hong_Kong', hour12: false })}</p>}
      </details>
    </>}
  </section>
}
