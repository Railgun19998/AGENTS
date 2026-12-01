// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { MarkdownLite } from '../src/client/widgets.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
it('renders file names as real project-scoped links, keeps paths in hover titles and preserves the raw code', async () => {
  const container = document.createElement('div'), root = createRoot(container)
  const path = 'file:///C:/Users/test-user/Documents/示例项目/报告 (终稿).md'
  const text = `[研究报告](${path})、[网页](https://example.com)\n\n\`原始路径 ${path}\``
  try {
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><MarkdownLite text={text} scopeId="chat-id" /></PanelProvider>))
    const link = container.querySelector('a')!
    expect(link.textContent).toBe('研究报告'); expect(link.title).toBe(path)
    const url = new URL(link.getAttribute('href')!, 'http://127.0.0.1:4178')
    expect(url.pathname).toBe('/orchestrator/api/file-links/preview')
    expect(url.searchParams.get('scope_id')).toBe('chat-id'); expect(url.searchParams.get('path')).toBe(path)
    expect(container.querySelectorAll('a')).toHaveLength(2)
    expect(container.querySelector('code')?.textContent).toBe('原始路径 ' + path)
    await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><MarkdownLite text={text} /></PanelProvider>))
    expect(container.querySelectorAll('a')).toHaveLength(1)
    expect(container.textContent).toContain('研究报告')
  } finally { act(() => root.unmount()) }
})
