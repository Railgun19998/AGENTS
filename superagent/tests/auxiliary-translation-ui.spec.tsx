// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { GroupChatMessages, type ChatMessage } from '../src/client/agents.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

it('reserves stable step positions, hides the source until settled and opens the original without changing timestamps or order', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const messages: ChatMessage[] = ['First thought', 'Second thought', 'Third thought', 'Old thought'].map((text, i) => ({
    key: 'event:' + i, order: i, author: '实现', agentId: 'executor', kind: '思考摘要', text, source: 'fixture',
    at: new Date(1000 * i).toISOString(), progress: { kind: 'thinking', text, summary: text, state: 'completed',
      truncated: false, message_id: null, thread_id: null, translation_id: i === 3 ? undefined : crypto.randomUUID() },
  }))
  const [first, second, third] = messages.map(m => m.progress!.translation_id!) as [string, string, string]
  let calls = 0
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path, 'http://fixture.local')
    if (url.pathname.endsWith('agent-avatars')) return Response.json({})
    expect(url.pathname).toBe('/orchestrator/api/progress-translations')
    expect(url.searchParams.get('ids')).toBe(calls ? first : [first, second, third].join(','))
    return Response.json(++calls < 3 ? { [second]: '第二步', [third]: null } : { [first]: '第一步' })
  }))
  try {
    const previews = () => [...container.querySelectorAll('.fc-thought-step')].map(row => row.querySelector('.fc-progress-preview')?.textContent)
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
      <GroupChatMessages id="task" messages={messages} />
    </PanelProvider>))
    expect(container.textContent).not.toMatch(/First thought|Second thought/)
    expect(container.textContent).toContain('正在翻译')
    expect(container.querySelector('.fc-thought-ring')).toBeTruthy()
    expect(previews()).toEqual([undefined, '第二步', 'Third thought', 'Old thought'])
    await act(async () => vi.advanceTimersByTimeAsync(600))
    expect(previews()).toEqual(['第一步', '第二步', 'Third thought', 'Old thought'])
    expect(container.textContent).toContain('已结束本段进度（4 步')
    expect(container.textContent).not.toContain('已完成工作')
    expect([...container.querySelectorAll('.fc-thought-step time')].map(time => time.getAttribute('datetime'))).toEqual(messages.map(m => m.at))
    await act(async () => container.querySelector<HTMLButtonElement>('[title="查看思考摘要原文"]')!.click())
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('First thought')
    expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain('Second thought')
    await act(async () => vi.advanceTimersByTimeAsync(10000))
    expect(calls).toBe(3)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  }
})
