/** Overall token consumption, grouped by provider rather than task or Agent. */
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import { useEffect, useRef, useState } from 'react'
import { tokenUsageCache } from './usage-cache.ts'
import type { TokenUsageReport } from '../cluster/token-usage.ts'
import { AUXILIARY_FEATURES, AUXILIARY_LABELS, type AuxiliaryUsage } from '../cluster/auxiliary-model.ts'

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

function AuxiliaryBreakdown({ rows }: { rows: AuxiliaryUsage[] }) {
  const tokens = (value: number | null) => value == null ? '未知' : number(value)
  return <details className="fc-aux-usage">
    <summary>辅助模型 · 累计</summary>
    <p className="fc-token-scope">辅助调用单独统计，未计入上方用量。各分项只累计模型返回的数值。译文缓存命中不会增加模型调用次数。</p>
    {AUXILIARY_FEATURES.map(feature => rows.filter(row => row.feature === feature).map(row =>
      <section className="fc-usage-provider" key={JSON.stringify([feature, row.runtime, row.model])} aria-label={AUXILIARY_LABELS[feature] + '用量'}>
        <h3>{AUXILIARY_LABELS[feature]}</h3>
        <p className="fc-usage-models">{row.label} · {row.model || '接口默认（未报告型号）'}</p>
        <div className="fc-token-breakdown">
          <div>调用次数 <span>{number(row.calls)}</span></div>
          <div>成功 / 失败 <span>{number(row.successes)} / {number(row.failures)}</span></div>
          <div>累计响应耗时 <span>{number(row.duration_ms)} ms</span></div>
          <div>输入 Token <span>{tokens(row.input_tokens)}</span></div>
          <div>输出 Token <span>{tokens(row.output_tokens)}</span></div>
          <div>模型缓存输入 Token <span>{tokens(row.cached_input_tokens)}
            {row.cached_input_tokens !== null && row.unreported_cache_calls !== 0 ? '（部分覆盖）' : ''}</span></div>
          {feature === 'translation' && <div>译文缓存命中 <span>{number(row.cache_hits)} 次</span></div>}
        </div>
        {row.unreported_calls > 0 && <p className="fc-usage-notice">{number(row.unreported_calls)} 次调用未完整返回用量。</p>}
      </section>))}
  </details>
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
        : <p className="fc-usage-notice">{data.auxiliary?.length ? '暂无常规调用记录。' : '暂无消耗记录，后续 AGENTS 调用将自动累计。'}</p>}
      {!!data.auxiliary?.length && <AuxiliaryBreakdown rows={data.auxiliary} />}
      <details><summary>统计说明</summary>
        <p className="fc-token-scope">仅统计启用后的 AGENTS 调用，包含对话、任务、自检和连接检查，按香港时间计日。未返回的用量不计入总数。</p>
        <p className="fc-token-scope">缓存输入已包含在输入内，推理输出已包含在输出内，不重复计入总量。分项未知或覆盖不完整时不推算差额。</p>
        {data.started_at && <p className="fc-token-scope">首条记录：{new Date(data.started_at).toLocaleString('zh-CN', { timeZone: 'Asia/Hong_Kong', hour12: false })}</p>}
      </details>
    </>}
  </section>
}
