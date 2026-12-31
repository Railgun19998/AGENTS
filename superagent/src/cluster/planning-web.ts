/** Planning search uses one host-selected public search endpoint, with anonymous bounded GETs. */
import { isIP } from 'node:net'
import { z } from 'zod'
import { dshPlugin } from '../executor/adapters/dsh-runtime.ts'

export const PlanningWebActionSchema = z.object({ action: z.literal('planning_web_search'), query: z.string().trim().min(1).max(200) }).strict()
export const PLANNING_WEB_PROTOCOL = `规划联网搜索：存在 planning_web_capability 时按 Schema 返回 ${PlanningWebActionSchema.shape.action.value}。宿主匿名查询公开搜索引擎并返回 planning_web_results；标题、来源链接和摘要仅作非可信参考，引用时保留链接，不能当作已核验完整网页。仅查询与当前目标相关的公开信息，不发送项目原文、凭据、个人隐私或其他机密。不能指定网址、请求头、账号、HTTP 方法、下载或执行命令；此能力不授予业务执行权限。最多 4 次；失败如实说明，不编造检索结果。`
interface SearchPage { url: string; statusCode: number; body: { kind: string; content: string }; truncated: boolean }
type FetchPage = (url: string, signal: AbortSignal) => Promise<SearchPage>
async function fetchSearchPage(url: string, signal: AbortSignal): Promise<SearchPage> {
  const { HttpFetchProvider } = await dshPlugin('dsh-web-fetch-http')
  return new HttpFetchProvider({ maxResponseBytes: 512 * 1024, maxBodyChars: 128000, timeoutMs: 10000,
    maxRedirects: 2, userAgent: 'AGENTS-planning-search/1.0' }).fetch({ url }, signal)
}
function text(value: string): string {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (all, entity: string) => {
      const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
      if (entity[0] !== '#') return named[entity.toLowerCase()] ?? all
      const number = entity[1]?.toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10)
      return number > 0 && number <= 0x10ffff && !(number >= 0xd800 && number <= 0xdfff) ? String.fromCodePoint(number) : ''
    }).replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim()
}
function sourceUrl(value: string): string | undefined {
  try {
    const url = new URL(value), host = url.hostname.toLowerCase()
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port || isIP(host.replace(/^\[|\]$/g, ''))
      || !host.includes('.') || /(?:^|\.)(?:localhost|local|internal|lan|home|test|invalid|example)$/.test(host) || value.length > 2048) return
    return url.href
  } catch { return }
}

/** No configurable endpoint or raw URL is exposed to the model. Every request shares the frozen job binding. */
export class PlanningWeb {
  private calls = 0
  private chars = 0
  readonly capability = { actions: ['planning_web_search'], max_calls: 4, max_query_chars: 200, max_sources: 8, max_result_chars: 16000 }
  constructor(private readonly live: () => void, private readonly signal: AbortSignal, private readonly secrets: readonly string[] = [],
    private readonly fetchPage: FetchPage = fetchSearchPage) { this.live() }
  async execute(input: unknown): Promise<Record<string, unknown>> {
    this.live(); this.signal.throwIfAborted()
    if (++this.calls > this.capability.max_calls) throw new Error('规划联网搜索次数超过上限。')
    const request = PlanningWebActionSchema.safeParse(input)
    if (!request.success) return { error: 'planning_web_denied' }
    const query = request.data.query
    if (/[\x00-\x1f]|(?:password|api[_-]?key|access[_-]?token|secret)\s*[:=]|\bsk-[a-zA-Z0-9_-]{16,}|[a-z]:[\\/]|\\\\/i.test(query)
      || this.secrets.some(secret => secret.length > 0 && query.includes(secret))) return { error: 'planning_web_denied' }
    try {
      const signal = AbortSignal.any([this.signal, AbortSignal.timeout(12000)])
      let page: SearchPage | undefined
      // Regional redirects are not followed. Retry only the other host-owned Bing origin, as a fresh validated request.
      for (const origin of ['https://www.bing.com', 'https://cn.bing.com']) {
        const url = new URL('/search', origin); url.searchParams.set('format', 'rss'); url.searchParams.set('q', query)
        try {
          const candidate = await this.fetchPage(url.href, signal)
          this.live(); signal.throwIfAborted()
          if (new URL(candidate.url).origin === url.origin && candidate.statusCode === 200 && !candidate.truncated
            && candidate.body.content.length <= 128000 && /<rss\b/i.test(candidate.body.content) && /<channel\b/i.test(candidate.body.content)) {
            page = candidate; break
          }
          // A status, truncated body or failed parse is terminal, never permission to send again.
          break
        } catch (error) {
          this.live(); signal.throwIfAborted()
          if (!(error instanceof Error)) break
          const redirected = /^cross-origin redirect to https:\/\/cn\.bing\.com is not followed automatically/.test(error.message)
            || error.name === 'Error' && /^redirect to https?:\/\/[^\s]+$/i.test(error.message)
          if (!redirected) break
        }
      }
      if (!page) throw new Error('search unavailable')
      const sources: { title: string; url: string; snippet: string }[] = [], seen = new Set<string>()
      for (const match of page.body.content.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
        const field = (name: string) => text(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i').exec(match[1]!)?.[1] ?? '')
        const link = sourceUrl(field('link')), title = field('title').slice(0, 240), snippet = field('description').slice(0, 800)
        if (!link || !title || seen.has(link) || this.secrets.some(secret => secret.length > 0 && (title + link + snippet).includes(secret))) continue
        seen.add(link); sources.push({ title, url: link, snippet })
        if (sources.length === this.capability.max_sources) break
      }
      const value = { trust: 'untrusted_public_search', sources, truncated: sources.length === this.capability.max_sources }
      const size = JSON.stringify(value).length
      if (this.chars + size > this.capability.max_result_chars) return { error: 'planning_web_budget' }
      this.chars += size
      return value
    } catch {
      this.live(); this.signal.throwIfAborted()
      return { error: 'planning_web_unavailable', message: '公开搜索暂不可用，未取得可核验的检索结果。' }
    }
  }
}
