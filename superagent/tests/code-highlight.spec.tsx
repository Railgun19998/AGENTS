// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MarkdownLite } from '../src/client/widgets.tsx'
import { GroupChatMessages } from '../src/client/agents.tsx'
import { highlightCode } from '../src/client/code-highlight.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let root: Root, container: HTMLDivElement
const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
const copyDescriptor = Object.getOwnPropertyDescriptor(document, 'execCommand')
const wrap = (content: React.ReactNode) => <PanelProvider t={((key: string) => key) as T} loadState={false}>{content}</PanelProvider>
beforeEach(() => { container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(() => {
  act(() => root.unmount()); container.remove(); vi.useRealTimers()
  if (clipboardDescriptor) Object.defineProperty(navigator, 'clipboard', clipboardDescriptor); else Reflect.deleteProperty(navigator, 'clipboard')
  if (copyDescriptor) Object.defineProperty(document, 'execCommand', copyDescriptor); else Reflect.deleteProperty(document, 'execCommand')
})

it.each([
  ['ts', 'const count: number = 0;'], ['javascript', 'const label = "你好";'], ['py', 'def result():\n    return 0'],
  ['json', '{"value":0,"missing":null}'], ['sql', 'SELECT * FROM samples WHERE strength = 0;'], ['sh', 'echo "$HOME"'],
  ['ps1', '$value = "你好"\nWrite-Output $value'], ['cpp', 'int main() { return 0; }'], ['r', 'value <- NULL'],
  ['css', '.result { color: red; }'], ['yaml', 'strength: 0\nmissing: null'],
])('highlights %s through the shared Markdown path without changing source text', async (language, source) => {
  await act(async () => root.render(wrap(<MarkdownLite text={'```' + language + '\n' + source + '\n```'} />)))
  await vi.waitFor(() => expect(container.querySelector('code.hljs span')).toBeTruthy())
  expect(container.querySelector('pre code')?.textContent).toBe(source)
})

it('keeps HTML and script samples inert after syntax highlighting', async () => {
  const source = '<img src=x onerror="window.injected=1"><script>window.injected=1</script>'
  await act(async () => root.render(wrap(<MarkdownLite text={'```html\n' + source + '\n```'} />)))
  await vi.waitFor(() => expect(container.querySelector('code.hljs span')).toBeTruthy())
  expect(container.querySelector('pre code')?.textContent).toBe(source)
  expect(container.querySelector('img,script')).toBeNull()
})

it('preserves unlabelled, unknown and oversized code as plain text and updates highlighted content', async () => {
  const source = '<unknown>& 中文\n\n  zero = 0'
  for (const language of ['', 'unknown-language']) {
    await act(async () => root.render(wrap(<MarkdownLite text={'```' + language + '\n' + source + '\n```'} />)))
    expect(container.querySelector('pre code')?.textContent).toBe(source)
    expect(container.querySelector('code.hljs')).toBeNull()
  }
  expect(highlightCode('x'.repeat(100_001), 'javascript')).toBeUndefined()
  expect(highlightCode(source, 'unknown-language')).toBeUndefined()
  await act(async () => root.render(wrap(<MarkdownLite text={'```TS\nconst value = 0;\n```'} />)))
  await vi.waitFor(() => expect(container.querySelector('code.hljs span')).toBeTruthy())
  await act(async () => root.render(wrap(<MarkdownLite text={'```TS\nconst value = null;\n```'} />)))
  expect(container.querySelector('pre code')?.textContent).toBe('const value = null;')
})

it('highlights worker originals while keeping the raw source available unchanged', async () => {
  const text = '```python\nresult = 0\n```'
  await act(async () => root.render(wrap(<GroupChatMessages id="fixture" messages={[
    { key: 'worker', order: 1, at: '2026-11-30T08:00:00Z', author: '研究 Agent', recipient: '总控', kind: '工作项完成', text, displayText: '检查完成', source: '事件 #1' },
  ]} />)))
  await act(async () => container.querySelector<HTMLButtonElement>('.fc-message-mask')!.click())
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"] code.hljs span')).toBeTruthy())
  expect(document.querySelector('.fc-message-original')?.textContent).toBe(text)
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  await act(async () => document.querySelector<HTMLButtonElement>('[role="dialog"] .dt-code-copy')!.click())
  expect(writeText).toHaveBeenCalledWith('result = 0')
})

it('copies the chosen complete code block without language labels, fences or highlighting markup and resets feedback', async () => {
  const source = '  const value = "中文 <tag> & 0";\n\nconsole.log(value);'
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  await act(async () => root.render(wrap(<MarkdownLite text={'```text\nother block\n```\n\n```js\n' + source + '\n```'} />)))
  await vi.waitFor(() => expect(container.querySelector('code[data-language="js"].hljs')).toBeTruthy())
  vi.useFakeTimers()
  const buttons = container.querySelectorAll<HTMLButtonElement>('.dt-code-copy')
  await act(async () => buttons[1]!.click())
  expect(writeText).toHaveBeenCalledExactlyOnceWith(source)
  expect(buttons[1]!.textContent).toContain('已复制')
  expect(buttons[0]!.textContent).toBe('复制')
  await act(async () => { vi.advanceTimersByTime(2000) })
  expect(buttons[1]!.textContent).toBe('复制')
})

it.each([false, true])('falls back to the copy command when Clipboard API is unavailable or rejected (reject=%s)', async reject => {
  const source = '原文\n  保留缩进与空行\n\n0 & null'
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: reject ? { writeText: vi.fn().mockRejectedValue(new Error('denied')) } : undefined })
  const copied: string[] = []
  Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn((command: string) => {
    expect(command).toBe('copy'); copied.push((document.activeElement as HTMLTextAreaElement).value); return true
  }) })
  await act(async () => root.render(wrap(<MarkdownLite text={'```unknown-language\n' + source + '\n```'} />)))
  const button = container.querySelector<HTMLButtonElement>('.dt-code-copy')!
  button.focus(); await act(async () => button.click())
  expect(copied).toEqual([source]); expect(button.textContent).toContain('已复制')
  expect(document.activeElement).toBe(button); expect(document.querySelector('textarea')).toBeNull()
})

it('shows a retry instead of a false success when both copy methods fail, then permits another attempt', async () => {
  const writeText = vi.fn().mockRejectedValueOnce(new Error('denied')).mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  Object.defineProperty(document, 'execCommand', { configurable: true, value: vi.fn(() => false) })
  await act(async () => root.render(wrap(<MarkdownLite text={'```text\n原始代码\n```'} />)))
  const button = container.querySelector<HTMLButtonElement>('.dt-code-copy')!
  await act(async () => button.click())
  expect(button.textContent).toBe('重试复制')
  await act(async () => button.click())
  expect(button.textContent).toBe('已复制'); expect(writeText).toHaveBeenLastCalledWith('原始代码')
})

it('does not show an old copy result after the code changes while clipboard access is pending', async () => {
  let resolveCopy!: () => void
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(() => new Promise<void>(resolve => { resolveCopy = resolve })) } })
  await act(async () => root.render(wrap(<MarkdownLite text={'```text\nold source\n```'} />)))
  await act(async () => container.querySelector<HTMLButtonElement>('.dt-code-copy')!.click())
  await act(async () => container.querySelector<HTMLButtonElement>('.dt-code-copy')!.click())
  expect(navigator.clipboard.writeText).toHaveBeenCalledTimes(1)
  await act(async () => root.render(wrap(<MarkdownLite text={'```text\nnew source\n```'} />)))
  await act(async () => resolveCopy())
  expect(container.querySelector('.dt-code-copy')?.textContent).toBe('复制')
  expect(container.querySelector('pre code')?.textContent).toBe('new source')
})
