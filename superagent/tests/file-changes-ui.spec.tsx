// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { PanelProvider } from '../src/client/provider.tsx'
import { GroupChatMessages, type ChatMessage } from '../src/client/agents.tsx'
import { FileChangesCard } from '../src/client/file-changes.tsx'
import type { FileChangeSummary } from '../src/cluster/file-changes.ts'
import type { T } from '../src/client/text.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root, container: HTMLDivElement, summary: FileChangeSummary
const requests: URL[] = []
const flush = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) }) }
const click = async (text: string) => { const button = [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === text)!; expect(button).toBeTruthy(); await act(async () => button.click()); await flush() }
const message = (key: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({ key, order: 1, at: new Date().toISOString(), author: '总控', kind: '总控回复', text: '已生成结果，检查通过。', source: '原文 #1', ...extra })
beforeEach(() => {
  requests.length = 0
  summary = { scope_id: 'chat-one', reply_id: 'delivery:first', partial: false, files: Array.from({ length: 5 }, (_, index) => ({ path: `输出目录/报告 (${index}).txt`, kind: 'added', bytes: 12, added: index + 1, removed: 0, diff: `+<script>unsafe</script>\n+Strength=0-${index}` })) }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', vi.fn(async (path: string, _init?: RequestInit) => {
    const url = new URL(path, 'http://127.0.0.1:4178'); requests.push(url)
    const details = url.searchParams.get('details') === '1'
    const value = { ...summary, files: summary.files.map(file => { if (details) return file; const { diff, ...metadata } = file; return metadata }) }
    return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
  }))
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals() })
async function render(messages = [message('reply', { fileChangesRef: 'delivery:first' })]) {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><GroupChatMessages id="chat-one" messages={messages} /><form aria-label="输入框"><textarea /></form></PanelProvider>))
  await flush()
}
it('keeps the delivery summary beneath its closing reply when later questions and replies arrive', async () => {
  const messages = [message('acceptance'), message('user', { author: '你', user: true }), message('worker', { author: '分析员', recipient: '总控' }), message('closing', { fileChangesRef: 'delivery:first' })]
  await render(messages)
  const card = document.querySelector('.fc-file-changes')!, article = card.closest('article')!
  expect(document.querySelectorAll('.fc-file-changes')).toHaveLength(1)
  expect(article.closest('li')).toBe(document.querySelectorAll('.fc-chat-log > li')[3])
  expect(article.querySelector('.fc-message-body')!.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(card.compareDocumentPosition(article.querySelector('.fc-message-actions')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(card.closest('form')).toBeNull()
  expect(card.textContent).toContain('已汇总 5 个文件'); expect(card.textContent).toContain('+15')
  expect(card.querySelectorAll('li')).toHaveLength(3)
  const link = card.querySelector('a')!, url = new URL(link.getAttribute('href')!, 'http://127.0.0.1:4178')
  expect(url.pathname).toBe('/orchestrator/api/file-links/preview'); expect(url.searchParams.get('scope_id')).toBe('chat-one')
  expect(url.searchParams.get('path')).toBe('输出目录/报告 (0).txt'); expect(link.title).toBe('输出目录/报告 (0).txt')
  expect(url.searchParams.get('reply_id')).toBe('delivery:first')
  expect(requests.every(url => url.searchParams.get('details') !== '1')).toBe(true)
  await click('再显示 2 个文件⌄'); expect(card.querySelectorAll('li')).toHaveLength(5)
  await click('收起文件列表⌃'); expect(card.querySelectorAll('li')).toHaveLength(3)
  await render([...messages, message('follow-up', { author: '你', user: true }), message('later-reply')])
  expect(document.querySelectorAll('.fc-file-changes')).toHaveLength(1)
  expect(card.closest('li')).toBe(document.querySelectorAll('.fc-chat-log > li')[3])
  expect(document.querySelectorAll('.fc-chat-log > li')[5]!.querySelector('.fc-file-changes')).toBeNull()
  expect(requests.filter(url => url.pathname.endsWith('/file-changes'))).toHaveLength(1)
})
it('loads exact differences only on request, renders them as text, and restores focus on Escape', async () => {
  await render(); const opener = [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === '查看更改')!
  opener.focus(); await click('查看更改')
  const dialog = document.querySelector('[role="dialog"]')!
  expect(requests.filter(url => url.searchParams.get('details') === '1')).toHaveLength(1)
  expect(dialog.querySelector('pre')!.textContent).toBe(summary.files[0]!.diff)
  expect(dialog.querySelector('script')).toBeNull(); expect(dialog.textContent).toContain('下载当前文件')
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(document.querySelector('[role="dialog"]')).toBeNull(); expect(document.activeElement).toBe(opener)
})
it('keeps registered results on their frozen preview and download routes and hides an empty summary', async () => {
  summary.files = [{ path: 'output/正式报告.pdf', kind: 'registered', bytes: 80, artifact: { task_id: 'task', id: 'frozen', name: '正式报告.pdf' } }]
  await render()
  expect(document.querySelector('.fc-file-changes a')!.getAttribute('href')).toBe('/orchestrator/api/task-groups/task/results/frozen/preview')
  await click('查看更改')
  expect(document.querySelector('[download]')!.getAttribute('href')).toBe('/orchestrator/api/task-groups/task/results/frozen/download')
  expect(document.querySelector('[download]')!.getAttribute('download')).toBe('正式报告.pdf')
  summary = { scope_id: 'empty', reply_id: 'empty-reply', files: [], partial: false }
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><FileChangesCard id="empty" replyId="empty-reply" /></PanelProvider>)); await flush()
  expect(document.querySelector('.fc-file-changes')).toBeNull()
})
it('does not attach a delivery card to plans, progress, acceptance reports or unrelated replies', async () => {
  await render([message('plan', { kind: '工作计划' }), message('progress'), message('acceptance')])
  expect(document.querySelector('.fc-file-changes')).toBeNull()
  expect(requests.map(url => url.href)).toEqual(['http://127.0.0.1:4178/orchestrator/api/agent-avatars'])
  expect(vi.mocked(fetch).mock.calls[0]?.[1]?.method ?? 'GET').toBe('GET')
})
it('keeps separately bound batches on their own replies after history is reopened', async () => {
  vi.stubGlobal('fetch', async (path: string) => {
    const url = new URL(path, 'http://127.0.0.1:4178'), reply = url.searchParams.get('reply_id')!
    requests.push(url)
    return new Response(JSON.stringify({ ...summary, reply_id: reply, files: [{ path: reply + '.txt', kind: 'added', bytes: 1, added: 1, removed: 0 }] }), { headers: { 'content-type': 'application/json' } })
  })
  const messages = [message('first', { fileChangesRef: 'delivery:first' }), message('later'), message('second', { fileChangesRef: 'delivery:second' })]
  await render(messages)
  const rows = document.querySelectorAll('.fc-chat-log > li')
  expect(rows[0]!.querySelector('.fc-file-changes')!.textContent).toContain('delivery:first.txt')
  expect(rows[1]!.querySelector('.fc-file-changes')).toBeNull()
  expect(rows[2]!.querySelector('.fc-file-changes')!.textContent).toContain('delivery:second.txt')
  await act(async () => root.render(<></>)); await render(messages)
  expect(document.querySelectorAll('.fc-file-changes')).toHaveLength(2)
  expect(document.querySelectorAll('.fc-chat-log > li')[0]!.textContent).toContain('delivery:first.txt')
})
