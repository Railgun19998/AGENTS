import { expect, it, vi } from 'vitest'
import { PlanningWeb } from '../src/cluster/planning-web.ts'

const item = (url = 'https://www.typescriptlang.org/docs/', title = 'Official &amp; docs', description = 'Public snippet') =>
  `<item><title>${title}</title><link>${url}</link><description>${description}</description></item>`
const page = (items = item()) => ({ url: 'https://www.bing.com/search', statusCode: 200,
  body: { kind: 'text', content: `<rss><channel>${items}</channel></rss>` }, truncated: false })
const action = { action: 'planning_web_search', query: 'TypeScript documentation' }
function fixture(response = page()) {
  const fetch = vi.fn(async (_url: string, _signal: AbortSignal) => response)
  const web = new PlanningWeb(() => {}, new AbortController().signal, ['configured-secret-marker'], fetch)
  return { web, fetch }
}
it('uses only the fixed anonymous search endpoint and returns bounded source links and snippets', async () => {
  const { web, fetch } = fixture()
  expect(await web.execute(action)).toMatchObject({ trust: 'untrusted_public_search', sources: [
    { title: 'Official & docs', url: 'https://www.typescriptlang.org/docs/', snippet: 'Public snippet' },
  ] })
  const url = new URL(fetch.mock.calls[0]![0])
  expect(url.origin + url.pathname).toBe('https://www.bing.com/search')
  expect([...url.searchParams.keys()].sort()).toEqual(['format', 'q'])
  expect(url.searchParams.get('q')).toBe(action.query)
  expect(fetch.mock.calls[0]![1]).toBeInstanceOf(AbortSignal)
})
it.each([{ ...action, url: 'http://127.0.0.1' }, { ...action, headers: { Authorization: 'secret' } }, { ...action, method: 'POST' },
  { action: 'planning_web_fetch', url: 'https://example.com' }, { ...action, query: 'x'.repeat(201) }, { ...action, query: '' }])('denies extra operations or malformed input before networking: %j', async input => {
  const { web, fetch } = fixture()
  expect(await web.execute(input)).toEqual({ error: 'planning_web_denied' }); expect(fetch).not.toHaveBeenCalled()
})
it.each(['password=secret', 'api_key:secret', 'configured-secret-marker', 'sk-abcdefghijklmnopqrstuvwx', 'C:\\Private\\file.txt', '\\\\server\\share', 'line\nline'])('does not send obvious credentials or local paths: %s', async query => {
  const { web, fetch } = fixture()
  expect(await web.execute({ ...action, query })).toEqual({ error: 'planning_web_denied' }); expect(fetch).not.toHaveBeenCalled()
})
it('filters private/credential URLs, duplicates and configured secrets from results', async () => {
  const { web } = fixture(page(['http://127.0.0.1/', 'http://10.0.0.1/', 'http://[::1]/', 'https://localhost.local/', 'file:///secret',
    'https://user:pass@public.com/', 'https://public.com:8080/', 'http://2130706433/'].map(url => item(url)).join('')
    + item() + item() + item('https://public.com/', 'configured-secret-marker')))
  expect(await web.execute(action)).toMatchObject({ sources: [{ url: 'https://www.typescriptlang.org/docs/' }] })
})
it('handles regional blocking by retrying only the fixed alternate search origin', async () => {
  const fetch = vi.fn(async (url: string) => {
    if (new URL(url).hostname === 'www.bing.com') throw new Error('redirect to https://untrusted.host')
    return { ...page(), url }
  })
  const web = new PlanningWeb(() => {}, new AbortController().signal, [], fetch)
  expect(await web.execute(action)).toMatchObject({ sources: [{ title: 'Official & docs' }] })
  expect(fetch.mock.calls.map(([url]) => new URL(url).origin)).toEqual(['https://www.bing.com', 'https://cn.bing.com'])
})
it.each(['html', 'http', 'truncated', 'cross-origin', 'oversize'] as const)('returns a truthful bounded failure for %s responses', async kind => {
  const response = page()
  if (kind === 'html') response.body.content = '<html>captcha</html>'
  if (kind === 'http') response.statusCode = 503
  if (kind === 'truncated') response.truncated = true
  if (kind === 'cross-origin') response.url = 'https://another.host/search'
  if (kind === 'oversize') response.body.content = 'x'.repeat(128001)
  const { web } = fixture(response)
  expect(await web.execute(action)).toMatchObject({ error: 'planning_web_unavailable' })
})
it('limits source count, per-job result volume and calls', async () => {
  const many = Array.from({ length: 12 }, (_, i) => item(`https://public.com/${i}`, 't'.repeat(500), 's'.repeat(1000))).join('')
  const { web } = fixture(page(many)), first = await web.execute(action)
  expect(first).toMatchObject({ sources: expect.any(Array), truncated: true })
  expect(first.sources).toHaveLength(8)
  expect(await web.execute(action)).toEqual({ error: 'planning_web_budget' })
  await web.execute(action); await web.execute(action)
  await expect(web.execute(action)).rejects.toThrow('次数超过上限')
})
it('checks binding again after awaiting search and preserves cancellation', async () => {
  let live = true
  const web = new PlanningWeb(() => { if (!live) throw new Error('stale binding') }, new AbortController().signal, [], async () => { live = false; return page() })
  await expect(web.execute(action)).rejects.toThrow('stale binding')
  const abort = new AbortController(), fetch = vi.fn(async () => { abort.abort(); return page() })
  const cancelled = new PlanningWeb(() => {}, abort.signal, [], fetch)
  await expect(cancelled.execute(action)).rejects.toThrow()
})
