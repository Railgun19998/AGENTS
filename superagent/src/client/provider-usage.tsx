/** Compact provider ring and account usage popover, shared by every workbench page. */
import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { usePanel } from './provider.tsx'
import type { AgentProfile } from '../cluster/configuration-model.ts'
import type { ProviderUsage, UsageLimit } from '../cluster/usage-model.ts'
import { TokenUsageSummary } from './token-usage.tsx'
import { providerUsageCache, tokenUsageCache } from './usage-cache.ts'

const colors: Record<string, string> = { codex: '#4e83d8', claude: '#d98264', deepseek: '#8070d5', deepseek_dsh: '#8070d5', antigravity: '#42a58b' }
const color = (id: string) => colors[id] ?? '#7d8c9b'
type UsageAgent = Pick<AgentProfile, 'enabled' | 'runtime' | 'model'>

const agyGroups = [
  { name: 'Gemini', model: /^gemini(?:-|$)/i, bucket: /^gemini(?:-|$)/, label: 'Gemini Models · ' },
  { name: 'Claude / GPT', model: /^(?:claude|gpt)(?:-|$)/i, bucket: /^3p(?:-|$)/, label: 'Claude and GPT models · ' },
]
// Only narrow the ring when all enabled AGY agents select the same known quota group.
// Cached provider.models may include an unused runtime default or a previous assignment.
function agyRingQuota(limits: UsageLimit[], models: string[]) {
  const group = agyGroups.find(group => models.length > 0 && models.every(model => group.model.test(model)))
  if (group) {
    const selected = limits.filter(limit => group.bucket.test(limit.id) || limit.label.startsWith(group.label))
    if (selected.length) return { limits: selected, group: group.name }
  }
  return { limits, group: '全部模型组' }
}
const hasReading = (provider: ProviderUsage) => provider.status === 'available' || provider.status === 'stale'
function remaining(provider: ProviderUsage, limits = provider.limits): number | undefined {
  if (!hasReading(provider)) return
  if (provider.id === 'deepseek' || provider.id === 'deepseek_dsh') {
    const balance = provider.balances.find(balance => balance.currency === 'CNY') ?? provider.balances[0]
    if (!balance) return
    return Math.max(0, Math.min(100, Number(balance.total)))
  }
  if (!limits.length) return
  return Math.min(...limits.map(limit => limit.remaining_percent))
}
function UsageRing({ providers, agyModels }: { providers: ProviderUsage[]; agyModels: string[] }) {
  const circumference = 2 * Math.PI * 13, count = providers.length, segment = circumference / Math.max(1, count), gap = count > 1 ? 4 : 0
  return <svg className="fc-usage-ring" viewBox="0 0 36 36" aria-hidden="true">
    {!count && <circle cx="18" cy="18" r="13" fill="none" stroke="currentColor" strokeWidth="4" opacity=".25" />}
    {providers.map((provider, index) => {
      const quota = provider.id === 'antigravity' ? agyRingQuota(provider.limits, agyModels) : undefined
      const percent = remaining(provider, quota?.limits), stale = provider.status === 'stale'
      const hint = quota && percent !== undefined ? `${quota.group} · 最低剩余 ${Number(percent.toFixed(1))}%`
        : percent !== undefined ? `${provider.kind === 'balance' ? '余额显示比例' : '剩余'} ${percent}%`
        : hasReading(provider) ? '点击查看详情' : provider.status === 'unconfigured' ? '未配置订阅账号' : '额度未知'
      return <g key={provider.id} data-provider={provider.id} transform={`rotate(${-90 + index * 360 / count} 18 18)`}>
        <circle cx="18" cy="18" r="13" fill="none" stroke={color(provider.id)} strokeWidth="4" opacity=".2"
          strokeDasharray={`${segment - gap} ${circumference - segment + gap}`} />
        {hasReading(provider) && <circle cx="18" cy="18" r="13" fill="none" stroke={color(provider.id)} strokeWidth={stale ? 2 : 4}
          strokeDasharray={`${(segment - gap) * (percent === undefined ? 1 : percent / 100)} ${circumference}`} />}
        <title>{provider.label}：{stale && '刷新失败 · 上次结果 · '}{hint}</title>
      </g>
    })}
    {providers.some(provider => provider.status === 'stale')
      ? <text x="18" y="23" textAnchor="middle" fill="currentColor" fontSize="15" fontWeight="bold">!</text>
      : <circle cx="18" cy="18" r="2" fill="currentColor" opacity=".45" />}
  </svg>
}
const time = (value: string) => new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const money = (value: string, currency: string) => `${currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : `${currency} `}${value}`

export function ProviderUsageControl({ compact = false, agents }: {
  compact?: boolean
  agents: readonly UsageAgent[] | undefined
}) {
  const { call } = usePanel(), pending = useRef(false)
  const [snapshot, setSnapshot] = useState(providerUsageCache.read)
  const [tokens, setTokens] = useState(() => tokenUsageCache.read()?.data)
  const data = snapshot?.data, error = snapshot?.failed
  const [open, setOpen] = useState(false), [refreshing, setRefreshing] = useState(false)
  const [quota, setQuota] = useState(false)
  const [tokenRevision, setTokenRevision] = useState(0)
  const [position, setPosition] = useState({ left: 12, bottom: 72 })
  const anchor = useRef<HTMLButtonElement>(null), panel = useRef<HTMLDivElement>(null), mounted = useRef(true), id = useId()
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    if (!open) return
    const place = () => {
      const box = anchor.current?.getBoundingClientRect()
      if (!box || !panel.current) return
      const left = Math.max(12, Math.min(box.left, window.innerWidth - panel.current.offsetWidth - 12))
      const bottom = Math.max(12, Math.min(window.innerHeight - box.top + 10, window.innerHeight - panel.current.offsetHeight - 12))
      setPosition({ left, bottom })
    }
    const close = (event: PointerEvent) => {
      if (!panel.current?.contains(event.target as Node) && !anchor.current?.contains(event.target as Node)) setOpen(false)
    }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); setOpen(false); anchor.current?.focus() } }
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place)
    if (panel.current) observer?.observe(panel.current)
    place(); panel.current?.focus()
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', key)
    window.addEventListener('resize', place); window.addEventListener('scroll', place, true)
    return () => { observer?.disconnect(); document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', key); window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true) }
  }, [open])
  const providers = data ?? []
  // Membership follows enabled agents, even when an old quota snapshot has a saved key or model.
  const active = agents?.filter(agent => agent.enabled) ?? []
  const enabled = new Set(active.map(agent => agent.runtime))
  const agyModels = active.filter(agent => agent.runtime === 'antigravity_cli').map(agent => agent.model)
  const ringProviders = providers.filter(provider => provider.runtimes.some(runtime => enabled.has(runtime)))
  const staleLabels = ringProviders.filter(provider => provider.status === 'stale').map(provider => provider.label)
  const staleNotice = staleLabels.length ? `${staleLabels.join('、')} 刷新失败，显示上次结果` : undefined
  const providerCount = data && agents ? `已启用的 Agent 使用 ${ringProviders.length} 个提供商` : undefined
  const refresh = useCallback(async () => {
    if (pending.current) return
    const stored = providerUsageCache.read()
    const cached = stored && (!snapshot || stored.nextQuery > snapshot.nextQuery) ? stored : snapshot
    if (cached && Date.now() < cached.nextQuery) { setSnapshot(cached); return }
    pending.current = true
    setTokenRevision(value => value + 1)
    setRefreshing(true)
    try {
      const result = await providerUsageCache.load(() => call('GET provider-usage'))
      if (mounted.current) setSnapshot(result)
    } finally {
      pending.current = false
      if (mounted.current) setRefreshing(false)
    }
  }, [call, snapshot])
  useEffect(() => {
    // The sidebar stays mounted when the popover closes. Each completed read sets its own deadline.
    let timer: number | undefined
    const check = () => {
      const remaining = (snapshot?.nextQuery ?? 0) - Date.now()
      if (remaining > 0) timer = window.setTimeout(check, Math.min(remaining, 300_000))
      else void refresh()
    }
    const resume = () => { if (!document.hidden) void refresh() }
    check()
    document.addEventListener('visibilitychange', resume)
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', resume) }
  }, [snapshot, refresh])
  return <div className={'fc-usage' + (compact ? ' is-compact' : '')}>
    <button ref={anchor} type="button" className="fc-usage-trigger" aria-label="查看模型用量、额度与余额" aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-description={staleNotice} title={providerCount ? [providerCount, staleNotice, '点击查看全部详情'].filter(Boolean).join(' · ') : '查看消耗、额度与余额'}
      onClick={() => { if (!open) void refresh(); setOpen(!open) }}>
      <UsageRing providers={ringProviders} agyModels={agyModels} /><span className={compact ? 'fc-sr-only' : undefined}>用量与额度{tokens ? <>
        <small>今日 {tokens.today.total_tokens.toLocaleString('zh-CN')} Token</small>
        <small>累计 {tokens.cumulative.total_tokens.toLocaleString('zh-CN')} Token</small>
      </> : <small>{refreshing ? '正在查询…' : providerCount ?? (error ? '查询失败' : '点击查看详情')}</small>}</span>
    </button>
    {open && createPortal(<div ref={panel} id={id} className="fc-usage-popover" role="dialog" aria-label="模型用量、额度与余额" tabIndex={-1} style={position}>
      <header><strong>用量与额度</strong><button type="button" aria-label="关闭额度面板" onClick={() => { setOpen(false); anchor.current?.focus() }}>×</button></header>
      <div className="fc-usage-switch" role="group" aria-label="查看内容">
        <button type="button" aria-pressed={!quota} onClick={() => setQuota(false)}>Token 消耗</button>
        <button type="button" aria-pressed={quota} onClick={() => setQuota(true)}>账号额度</button>
      </div>
      <div className="fc-usage-providers" hidden={quota}><TokenUsageSummary revision={tokenRevision} onData={setTokens} /></div>
      <div className="fc-usage-providers" hidden={!quota}>
        <p className="fc-usage-notice">工作台每 5 分钟自动刷新额度，期间显示上次结果。</p>
        {error && <p className="fc-usage-notice" role="status">{data ? '查询失败，当前显示上次查询结果。' : '额度查询失败，请重试。'}<button type="button" disabled={refreshing} onClick={() => void refresh()}>重试</button></p>}
        {!data && !error && <p className="fc-usage-empty" role="status">正在读取账号额度…</p>}
        {data && providers.length === 0 && <p className="fc-usage-empty">尚未接入模型提供商，可在 Agents 中配置。</p>}
        {providers.map(provider => <section className="fc-usage-provider" key={provider.id} aria-label={`${provider.label}额度信息`}>
          <h3><span className="fc-usage-dot" style={{ background: color(provider.id) }} /><span>{provider.label}</span><small>{provider.kind === 'balance' ? '按量计费' : '订阅额度'}</small></h3>
          {provider.source && <p className="fc-usage-source">{provider.source}</p>}
          {provider.models.length > 0 && <p className="fc-usage-models" title={provider.models.join('、')}>已选模型：{provider.models.join('、')}</p>}
          {!hasReading(provider) ? <p className="fc-usage-notice">
            <strong>{provider.status === 'unconfigured' ? '未配置订阅账号' : provider.status === 'unsupported' ? '暂不支持查询' : '暂时无法查询'}</strong>{provider.detail}</p>
            : <>
              {provider.status === 'stale' ? <p className="fc-usage-notice" role="status">
                <strong>刷新失败{provider.failed_at && <> · <time dateTime={provider.failed_at}>{time(provider.failed_at)}</time></>}</strong>
                {provider.detail}<br />以下为上次成功查询的结果（<time dateTime={provider.checked_at}>{time(provider.checked_at)}</time>）
              </p> : provider.detail && <p className="fc-usage-notice">{provider.detail}</p>}
              {provider.limits.map(limit => <div className="fc-usage-window" key={limit.id}>
                <div className="fc-usage-row"><span>{limit.label}</span><strong>剩余 {Number(limit.remaining_percent.toFixed(1))}%</strong></div>
                <progress value={limit.remaining_percent} max={100} aria-label={`${provider.label} ${limit.label}剩余额度`} style={{ '--usage-color': limit.remaining_percent <= 10 ? '#c65050' : color(provider.id) } as CSSProperties} />
                {limit.resets_at && <small>{time(limit.resets_at)} 重置</small>}
              </div>)}
              {provider.balances.map(balance => <div key={balance.currency} className="fc-usage-balance">
                <div className="fc-usage-row"><span>可用余额 · {balance.currency}</span><strong>{money(balance.total, balance.currency)}</strong></div>
                <div className="fc-usage-row"><span>充值余额</span><span>{money(balance.topped_up, balance.currency)}</span></div>
                <div className="fc-usage-row"><span>赠送余额</span><span>{money(balance.granted, balance.currency)}</span></div>
              </div>)}
              {provider.credits && <div className="fc-usage-row"><span>Credits</span><span>{provider.credits.unlimited ? '不限量' : provider.credits.balance === undefined ? '未提供余额' : `${provider.credits.balance} credits`}</span></div>}
              {provider.status === 'available' && provider.checked_at && <p className="fc-usage-updated">更新于 {time(provider.checked_at)}</p>}
            </>}
        </section>)}
      </div>
      <footer hidden={!quota}><span>提供商内的模型可能共享限额</span><button type="button" disabled={refreshing} onClick={() => void refresh()}>{refreshing ? '刷新中…' : '刷新'}</button></footer>
    </div>, document.body)}
  </div>
}
