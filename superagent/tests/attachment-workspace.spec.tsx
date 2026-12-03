// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'
vi.mock('../src/cluster/runtime-models.ts', () => ({ runtimeModels: vi.fn(async () => ({ models: [{ id: 'test', label: 'test' }], default_model: 'test' })) }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
afterEach(() => { if (root) act(() => root.unmount()); container?.remove(); host?.close(); vi.unstubAllGlobals() })
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) }) }
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === label)!
async function setup() {
  host = clusterHost(); container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers), response = await host.request(init.method ?? 'GET', url, init.body ? JSON.parse(String(init.body)) : undefined, Object.fromEntries(headers.entries()))
    return new Response(JSON.stringify(response.body), { status: response.status })
  })
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}><WorkspacePage /></PanelProvider>))
  await flush()
}
async function drop(files: File[], form = document.querySelector<HTMLFormElement>('.fc-composer')!) {
  const event = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: { files, types: ['Files'] } })
  await act(async () => form.dispatchEvent(event))
  for (let count = 0; count < 30 && document.body.textContent?.includes('上传 / 解析中'); count++) await flush()
}
it('uploads through the actual HTTP boundary, submits a file-only message and reopens its persisted preview', async () => {
  await setup()
  expect(document.body.textContent).not.toContain('添加图片或文件')
  expect(document.querySelector('.fc-attachment-picker')).toBeNull()
  await drop([new File(['label,value\nfrom-file,407'], 'sample.csv', { type: 'text/csv' })])
  expect(document.body.textContent).toContain('已上传')
  expect(button('发送').disabled).toBe(false)
  await act(async () => button('发送').click()); await flush()
  await vi.waitFor(() => expect(host.orchestrator.conversations.list('local-owner')).toHaveLength(1))
  const chat = host.orchestrator.conversations.list('local-owner')[0]!
  expect(host.store.cluster.groups.list()).toEqual([])
  expect(host.store.cluster.attachments.inputs(chat.id, 'local-owner')[0]?.text).toContain('from-file,407')
  await flush()
  const attachments = document.querySelector<HTMLButtonElement>('[aria-label="对话文件（1）"]')!
  expect(attachments.closest('.fc-conversation-heading')).toBeTruthy()
  expect(attachments.getAttribute('aria-expanded')).toBe('false')
  expect(document.querySelector('.fc-attachment-menu')).toBeNull()
  await act(async () => attachments.click()); await flush()
  await act(async () => button('预览').click()); await flush()
  expect(document.body.textContent).toContain('from-file,407')
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(document.querySelector('.fc-attachment-menu')).toBeNull()
  expect(document.activeElement).toBe(attachments)
  await act(async () => attachments.click())
  await act(async () => document.querySelector('textarea')!.dispatchEvent(new Event('pointerdown', { bubbles: true })))
  expect(document.querySelector('.fc-attachment-menu')).toBeNull()
  host.store.set('master-chat-tools:' + chat.id, { requests: [], events: [
    { type: 'tool.call', tool: 'Read', at: new Date().toISOString() },
    { type: 'tool.call', tool: 'Write', at: new Date().toISOString() },
  ] })
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="刷新协作消息"]')!.click()); await flush()
  expect(attachments.getAttribute('aria-label')).toBe('对话文件与工具记录（3）')
  expect(attachments.querySelector('span')?.textContent).toBe('3')
  expect(document.querySelector('.fc-chat-tool-inbox')).toBeNull()
  await act(async () => attachments.click())
  const panel = document.querySelector('.fc-attachment-menu')!
  expect(panel.querySelector('.fc-attachments')?.textContent).toContain('sample.csv')
  expect(panel.querySelector('summary')?.textContent).toBe('工具记录（2）')
  expect(panel.querySelectorAll('details li')).toHaveLength(2)
  expect(panel.querySelector<HTMLDetailsElement>('details')!.open).toBe(false)
  await act(async () => document.querySelector('textarea')!.dispatchEvent(new Event('pointerdown', { bubbles: true })))
  const field = document.querySelector<HTMLFormElement>('.fc-chat-composer')!
  await drop([new File(['followup'], 'more.txt')], field)
  await act(async () => button('发送').click()); await flush()
  await vi.waitFor(() => expect(host.store.cluster.attachments.list(chat.id, 'local-owner')).toHaveLength(2))
})
it('blocks unsupported attachments, lets the user remove them and accepts dropped and pasted files', async () => {
  await setup(); await drop([new File(['not a word file'], 'bad.docx')])
  expect(document.body.textContent).toContain('Office 附件无法完整解析'); expect(button('发送').disabled).toBe(true)
  await act(async () => button('移除').click()); await flush()
  expect(document.body.textContent).not.toContain('bad.docx')
  await drop([new File(['drop-content'], 'drop.txt')])
  expect(document.body.textContent).toContain('drop.txt')
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: { files: [new File(['paste-content'], 'paste.txt')] } })
  await act(async () => document.querySelector('textarea')!.dispatchEvent(paste)); await flush(); await flush()
  expect(document.body.textContent).toContain('paste.txt')
})
it('uploads files through the composer file picker and exposes both attachment entry points', async () => {
  await setup()
  const field = document.querySelector<HTMLInputElement>('input[type="file"]')!
  expect(field.multiple).toBe(true); expect(field.accept).toContain('.pdf')
  const choose = vi.spyOn(field, 'click')
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="添加附件"]')!.click())
  await act(async () => button('文件').click())
  expect(choose).toHaveBeenCalledTimes(2)
  Object.defineProperty(field, 'files', { configurable: true, value: [new File(['picker-content'], 'picker.txt')] })
  await act(async () => field.dispatchEvent(new Event('change', { bubbles: true })))
  await vi.waitFor(() => expect(document.body.textContent).toContain('已上传'))
  expect(document.body.textContent).toContain('picker.txt')
  expect(button('发送').disabled).toBe(false)
})
