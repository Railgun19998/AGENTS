// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createCanvas } from '@napi-rs/canvas'
import { WorkspacePage } from '../src/client/workspace.tsx'
import { ProjectWorkbench } from '../src/client/project-workbench.tsx'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import { clusterHost } from './fixtures/cluster.ts'
import { saveAttachmentRun } from '../src/cluster/attachment-batches.ts'
vi.mock('../src/cluster/runtime-usage.ts', () => ({ runtimeUsage: vi.fn().mockRejectedValue(new Error('isolated usage fixture')) }))
vi.mock('../src/cluster/runtime-models.ts', () => ({ runtimeModels: vi.fn(async () => ({ models: [{ id: 'test', label: 'test' }], default_model: 'test' })) }))
globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
afterEach(() => { if (root) act(() => root.unmount()); container?.remove(); host?.close(); vi.unstubAllGlobals() })
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) }) }
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === label)!
async function click(label: string) { await act(async () => button(label).click()); await flush() }
async function openDrafts() {
  await click('设置')
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="未发送附件"]')!.click()); await flush()
  const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-label="未发送附件"]')!
  expect(dialog).toBeTruthy()
  return dialog
}
async function closeDrafts(dialog: HTMLElement) {
  await act(async () => dialog.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')!.click()); await flush()
  expect(document.querySelector('[role="dialog"]')).toBeNull()
}
async function setup(workbench = false) {
  host = clusterHost(); container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    const body = init.body instanceof Blob ? Buffer.from(await new Promise<ArrayBuffer>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result as ArrayBuffer); reader.onerror = reject; reader.readAsArrayBuffer(init.body as Blob) }))
      : init.body ? JSON.parse(String(init.body)) : undefined
    const response = await host.request(init.method ?? 'GET', url, body, Object.fromEntries(headers.entries()))
    return new Response(JSON.stringify(response.body), { status: response.status })
  })
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>{workbench ? <ProjectWorkbench /> : <WorkspacePage />}</PanelProvider>))
  await flush()
}
async function upload(element: HTMLElement, event: Event, count = 1) {
  const total = () => host.store.cluster.attachments.drafts('local-owner').total
  const expected = total() + count
  await act(async () => {
    element.dispatchEvent(event)
    await vi.waitFor(() => expect(total()).toBe(expected))
  })
  expect(document.body.textContent).not.toContain('上传中…')
}
async function drop(files: File[], form = document.querySelector<HTMLFormElement>('.fc-composer')!) {
  const event = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: { files, types: ['Files'] } })
  await upload(form, event, files.length)
}
it('recovers an upload after navigation and removes only an explicitly confirmed draft copy', async () => {
  await setup(true)
  await drop([new File(['fixture'], 'unsent.txt')])
  const id = (await host.request('GET', 'attachment-drafts')).body.items[0].id
  await click('设置'); await click('新聊天')
  expect(document.querySelector('[aria-label="待发送附件"]')?.textContent).toContain('unsent.txt')
  const dialog = await openDrafts()
  const list = dialog.querySelector('ul[aria-label="未发送附件"]')!
  expect(list.textContent).toContain('unsent.txt')
  expect(list.querySelector('a')?.getAttribute('href')).toBe('/orchestrator/api/attachments/' + id + '/content')
  await click('移除副本'); await click('保留')
  expect((await host.request('GET', 'attachment-drafts')).body.total).toBe(1)
  await click('移除副本'); await click('确认移除副本')
  expect((await host.request('GET', 'attachment-drafts')).body.items).toEqual([])
  await closeDrafts(dialog)
  await click('新聊天')
  expect(document.querySelector('[aria-label="待发送附件"]')).toBeNull()
})
it('keeps pending uploads locked until the send settles without leaving the settings page', async () => {
  await setup(true)
  await drop([new File(['fixture'], 'pending.txt')])
  const original = globalThis.fetch
  let finish!: () => Promise<void>
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => path.endsWith('/conversations') && init?.method === 'POST'
    ? new Promise<Response>(resolve => { finish = async () => resolve(await original(path, init)) }) : original(path, init))
  await click('发送')
  const dialog = await openDrafts()
  expect(button('移除副本').disabled).toBe(true)
  await act(async () => finish()); await flush()
  expect(button('刷新附件')).toBeTruthy()
  await click('刷新附件')
  expect(button('移除副本')).toBeUndefined()
  expect((await host.request('GET', 'attachment-drafts')).body.total).toBe(0)
  await closeDrafts(dialog)
  await click('新聊天')
  expect(document.querySelector('[aria-label="待发送附件"]')).toBeNull()
})
it('uploads through the actual HTTP boundary, submits a file-only message and reopens its persisted preview', async () => {
  await setup()
  expect(document.body.textContent).not.toContain('添加图片或文件')
  expect(document.querySelector('.fc-attachment-picker')).toBeNull()
  await drop([new File(['label,value\nfrom-file,407'], 'sample.csv', { type: 'text/csv' })])
  expect(document.body.textContent).toContain('原件已保存')
  expect(button('发送').disabled).toBe(false)
  await act(async () => button('发送').click()); await flush()
  await vi.waitFor(() => expect(host.orchestrator.conversations.list('local-owner')).toHaveLength(1))
  const chat = host.orchestrator.conversations.list('local-owner')[0]!
  expect(host.store.cluster.groups.list()).toEqual([])
  const original = host.store.cluster.attachments.list(chat.id, 'local-owner')[0]!
  expect((await host.store.cluster.attachments.extract(original.id, chat.id, 'local-owner')).text).toContain('from-file,407')
  await flush()
  expect(document.querySelector('.fc-conversation-heading .fc-attachment-trigger')).toBeNull()
  expect(document.querySelector('[aria-label="刷新协作消息"]')).toBeNull()
  const drawerToggle = document.querySelector<HTMLButtonElement>('[aria-label="概览面板"]')!
  expect(drawerToggle.textContent?.trim()).toBe('概览')
  if (drawerToggle.getAttribute('aria-expanded') !== 'true') { await act(async () => drawerToggle.click()); await flush() }
  expect(document.querySelector('.fc-drawer-tabs')?.textContent).toContain('记忆')
  const filesTab = () => [...document.querySelectorAll<HTMLButtonElement>('.fc-drawer-tabs [role="tab"]')].find(item => item.textContent?.startsWith('成果'))!
  await vi.waitFor(() => expect(filesTab().textContent).toBe('成果 (1)'))
  await act(async () => filesTab().click()); await flush()
  await act(async () => button('预览').click()); await flush()
  expect(document.querySelector('iframe')?.getAttribute('src')).toBe(`/orchestrator/api/attachments/${original.id}/preview`)
  await act(async () => button('收起').click()); await flush()
  expect(document.querySelector('iframe')).toBeNull()
  host.store.set('master-chat-tools:' + chat.id, { requests: [], events: [
    { type: 'tool.call', tool: 'Read', at: new Date().toISOString() },
    { type: 'tool.call', tool: 'Write', at: new Date().toISOString() },
  ] })
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect(filesTab().textContent).toBe('成果 (3)')
  expect(document.querySelector('.fc-chat-tool-inbox')).toBeNull()
  const panel = document.querySelector('.fc-context-drawer')!
  expect(panel.querySelector('.fc-attachments')?.textContent).toContain('sample.csv')
  expect(panel.querySelector('summary')?.textContent).toBe('工具记录（2）')
  expect(panel.querySelectorAll('details li')).toHaveLength(2)
  expect(panel.querySelector<HTMLDetailsElement>('details')!.open).toBe(false)
  const field = document.querySelector<HTMLFormElement>('.fc-chat-composer')!
  await drop([new File(['followup'], 'more.txt')], field)
  await act(async () => button('发送').click()); await flush()
  await vi.waitFor(() => expect(host.store.cluster.attachments.list(chat.id, 'local-owner')).toHaveLength(2))
})
it('saves unsupported originals without requiring extraction, permits draft removal and accepts drop and paste', async () => {
  await setup(); await drop([new File(['not a word file'], 'bad.docx')])
  expect(document.body.textContent).toContain('原件已保存'); expect(button('发送').disabled).toBe(false)
  await act(async () => button('移除').click()); await flush()
  expect(document.body.textContent).not.toContain('bad.docx')
  await drop([new File(['drop-content'], 'drop.txt')])
  expect(document.body.textContent).toContain('drop.txt')
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: { files: [new File(['paste-content'], 'paste.txt')] } })
  await upload(document.querySelector('textarea')!, paste)
  expect(document.body.textContent).toContain('paste.txt')
})
it('cancels queued and active image tiles independently and clears the progress overlay when saved', async () => {
  await setup()
  const revoke = vi.fn(), original = globalThis.fetch
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(file: File) { return 'blob:' + file.name }
    static revokeObjectURL = revoke
  })
  const uploads: string[] = []
  let signal!: AbortSignal
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => {
    if (init.body instanceof File) {
      uploads.push(init.body.name)
      if (uploads.length === 1) return new Promise<Response>((_, reject) => {
        signal = init.signal!
        signal.addEventListener('abort', () => reject(signal.reason))
      })
    }
    return original(path, init)
  })
  const bytes = new Uint8Array(createCanvas(10, 10).toBuffer('image/png'))
  const files = ['first.png', 'second.png', 'third.png'].map(name => new File([bytes], name, { type: 'image/png' }))
  const textarea = container.querySelector('textarea')!
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: { files } })
  await act(async () => { textarea.dispatchEvent(paste) })
  const picker = container.querySelector('.fc-attachment-picker')!
  const remove = (label: string) => picker.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click()
  expect(picker.nextElementSibling).toBe(textarea)
  expect(picker.querySelectorAll('.fc-draft-image [role="status"] .dt-spinner')).toHaveLength(3)
  expect(picker.querySelector('strong')).toBeNull()
  expect(button('发送').disabled).toBe(true)
  await act(async () => remove('取消上传 second.png'))
  expect(signal.aborted).toBe(false)
  expect(picker.querySelectorAll('.fc-draft-image')).toHaveLength(2)
  const last = picker.querySelector('[src="blob:third.png"]')!
  await act(async () => {
    remove('取消上传 first.png')
    await vi.waitFor(() => expect(host.store.cluster.attachments.drafts('local-owner').total).toBe(1))
  })
  expect(signal.aborted).toBe(true)
  expect(uploads).toEqual(['first.png', 'third.png'])
  expect(picker.querySelector('.fc-draft-uploading')).toBeNull()
  expect(picker.querySelector('img')).toBe(last)
  expect(picker.textContent).toBe('')
  expect(button('发送').disabled).toBe(false)
  await act(async () => remove('移除 third.png'))
  expect(container.querySelector('.fc-attachment-picker')).toBeNull()
  expect(host.store.cluster.attachments.drafts('local-owner').total).toBe(0)
  expect(revoke.mock.calls.flat()).toEqual(['blob:second.png', 'blob:first.png', 'blob:third.png'])
})
it('shows the upload error and allows retrying an image without leaving the spinner behind', async () => {
  await setup()
  const original = globalThis.fetch
  vi.stubGlobal('fetch', (path: string, init: RequestInit) => init.body instanceof File
    ? new Response(JSON.stringify({ error: '图片上传失败' }), { status: 409 }) : original(path, init))
  const file = new File([new Uint8Array(createCanvas(12, 10).toBuffer('image/png'))], 'retry.png', { type: 'image/png' })
  const field = container.querySelector<HTMLInputElement>('input[type="file"]')!
  Object.defineProperty(field, 'files', { value: [file] })
  await act(async () => { field.dispatchEvent(new Event('change', { bubbles: true })) })
  expect(container.querySelector('.fc-attachment-picker')?.textContent).toContain('图片上传失败')
  expect(container.querySelector('.fc-draft-uploading')).toBeNull()
  expect(button('发送').disabled).toBe(true)
  vi.stubGlobal('fetch', original)
  await act(async () => {
    button('重试').click()
    await vi.waitFor(() => expect(host.store.cluster.attachments.drafts('local-owner').total).toBe(1))
  })
  expect(container.querySelector('.fc-draft-image [aria-label="移除 retry.png"]')).toBeTruthy()
  expect(container.querySelector('.fc-draft-uploading')).toBeNull()
  expect(button('发送').disabled).toBe(false)
})
it('previews pasted images locally and restores the right saved originals after reopening a conversation', async () => {
  await setup()
  const create = vi.fn().mockReturnValueOnce('blob:first').mockReturnValueOnce('blob:second'), revoke = vi.fn()
  vi.stubGlobal('URL', class extends URL { static createObjectURL = create; static revokeObjectURL = revoke })
  const png = [12, 21].map(width => new Uint8Array(createCanvas(width, 10).toBuffer('image/png')))
  const files = png.map(bytes => new File([bytes], 'image.png', { type: 'image/png' }))
  files.splice(1, 0, new File(['notes'], 'notes.txt'))
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: { files } })
  await upload(document.querySelector('textarea')!, paste, files.length)
  const urls = (selector: string) => [...container.querySelectorAll(selector + ' .fc-attachment-thumb img')].map(img => img.getAttribute('src'))
  expect(urls('.fc-attachment-picker')).toEqual(['blob:first', 'blob:second'])
  expect(create).toHaveBeenCalledTimes(2)
  await click('发送')
  expect(revoke.mock.calls.flat()).toEqual(['blob:first', 'blob:second'])
  const chat = host.orchestrator.conversations.list('local-owner')[0]!
  const saved = host.store.cluster.attachments.list(chat.id, 'local-owner').filter(file => file.kind === 'image')
  const expected = saved.map(file => '/orchestrator/api/attachments/' + file.id + '/preview')
  expect(new Set(expected).size).toBe(2)
  expect(urls('.fc-chat-log')).toEqual(expected)
  for (const [i, url] of expected.entries()) {
    const result = await host.request('GET', url, undefined, { 'x-orchestrator-request': undefined, 'sec-fetch-site': 'same-origin' })
    expect(result.status).toBe(200)
    expect(result.body).toEqual(Buffer.from(png[i]!))
  }
  await act(async () => root.render(<PanelProvider key="reopen" t={((key: string) => key) as T} loadState={false}>
    <WorkspacePage conversationId={chat.id} onSelect={() => {}} /></PanelProvider>))
  await flush()
  expect(urls('.fc-chat-log')).toEqual(expected)
  const thumbs = container.querySelectorAll<HTMLButtonElement>('.fc-chat-log .fc-attachment-thumb')
  await act(async () => thumbs[1]!.click())
  expect(document.querySelector('.fc-image-dialog img')?.getAttribute('src')).toBe(expected[1])
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
  expect(document.querySelector('.fc-image-dialog')).toBeNull()
  await act(async () => thumbs[0]!.querySelector('img')!.dispatchEvent(new Event('error')))
  expect(thumbs[0]!.textContent).toContain('重试预览')
  await act(async () => thumbs[0]!.click())
  expect(urls('.fc-chat-log')).toEqual(expected)
})
it('uploads files through the composer file picker attachment button', async () => {
  await setup()
  const field = document.querySelector<HTMLInputElement>('input[type="file"]')!
  expect(field.multiple).toBe(true); expect(field.accept).toBe('')
  const choose = vi.spyOn(field, 'click')
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="添加附件"]')!.click())
  expect(choose).toHaveBeenCalledTimes(1)
  Object.defineProperty(field, 'files', { configurable: true, value: [new File(['picker-content'], 'picker.txt')] })
  await upload(field, new Event('change', { bubbles: true }))
  expect(document.body.textContent).toContain('原件已保存')
  expect(document.body.textContent).toContain('picker.txt')
  expect(button('发送').disabled).toBe(false)
})
it('renders attachment processing records inside the Files drawer tab instead of above the chat transcript', async () => {
  await setup()
  const textarea = document.querySelector<HTMLTextAreaElement>('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, '查看附件处理记录')
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => button('发送').click()); await flush()
  await vi.waitFor(() => expect(host.orchestrator.conversations.list('local-owner')).toHaveLength(1))
  const chat = host.orchestrator.conversations.list('local-owner')[0]!
  saveAttachmentRun(host.store, {
    id: 'run-1', input_id: 'input-1', scope: chat.id, owner: 'local-owner', saved: 0,
    budget: { bytes: 1024, images: 4, chars: 10000 }, goal: '检查附件', state: 'paused',
    batches: [{ id: 'batch-1', files: [], state: 'unknown', attempts: 1, error: '本批调用已发出，但未确认读取结果；不会自动重跑。' }],
    failures: [], updated_at: new Date().toISOString(),
  })
  const drawerToggle = document.querySelector<HTMLButtonElement>('[aria-label="概览面板"]')!
  if (drawerToggle.getAttribute('aria-expanded') !== 'true') { await act(async () => drawerToggle.click()); await flush() }
  await act(async () => document.dispatchEvent(new Event('visibilitychange'))); await flush()
  expect(document.querySelector('.fc-command-workspace > .fc-attachment-progress')).toBeNull()
  const filesTab = () => [...document.querySelectorAll<HTMLButtonElement>('.fc-drawer-tabs [role="tab"]')].find(item => item.textContent?.startsWith('成果'))!
  await vi.waitFor(() => expect(filesTab().textContent).toBe('成果 (1)'))
  await act(async () => filesTab().click()); await flush()
  const panel = document.querySelector('.fc-context-drawer')!
  expect(panel.querySelector('.fc-attachment-progress')).toBeTruthy()
  expect(panel.textContent).toContain('附件处理记录（1）')
  expect(panel.textContent).toContain('仅重试此批读取')
})
