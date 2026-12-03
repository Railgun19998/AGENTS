// @vitest-environment jsdom
import { createCanvas } from '@napi-rs/canvas'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clusterHost } from './fixtures/cluster.ts'
import { PanelProvider } from '../src/client/provider.tsx'
import { GroupChatMessages, TaskConversation, type ChatMessage } from '../src/client/agents.tsx'
import { AgentProfilesSection } from '../src/client/cluster-profiles.tsx'
import { WorkspacePage } from '../src/client/workspace.tsx'
import type { T } from '../src/client/text.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true
let host: ReturnType<typeof clusterHost>, root: Root, container: HTMLDivElement
beforeEach(() => {
  host = clusterHost(); container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    const response = await host.request(init.method ?? 'GET', path, init.body, Object.fromEntries(new Headers(init.headers).entries()))
    return new Response(JSON.stringify(response.body), { status: response.status })
  })
})
afterEach(() => { act(() => root.unmount()); container.remove(); host.close(); vi.unstubAllGlobals() })
const image = () => createCanvas(32, 64).toBuffer('image/png')
async function save(id: string) {
  return host.request('PUT', `agent-profiles/${id}/avatar`, { name: '头像.png', data: image().toString('base64'), expected_revision: null }, { 'idempotency-key': crypto.randomUUID() })
}
async function render(children: React.ReactNode) {
  await act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>{children}</PanelProvider>))
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

it('distinguishes same-name members by ID, falls back for unidentified historical messages and recovers after an image error', async () => {
  await save('researcher'); await save('analyst')
  const messages: ChatMessage[] = ['researcher', 'analyst', undefined].map((agentId, i) => ({ agentId, author: '同名成员', key: String(i), order: i,
    at: new Date().toISOString(), text: '原文', kind: '角色消息', source: 'test' }))
  await render(<GroupChatMessages id="same-name" messages={messages} />)
  await vi.waitFor(() => expect(container.querySelectorAll('.fc-chat-avatar img')).toHaveLength(2))
  const avatars = container.querySelectorAll('.fc-chat-avatar'), images = container.querySelectorAll('img')
  expect(images[0]!.src).toContain('/researcher/avatar/preview?v='); expect(images[1]!.src).toContain('/analyst/avatar/preview?v=')
  expect(avatars[2]!.textContent).toBe('同')
  await act(async () => images[0]!.dispatchEvent(new Event('error')))
  expect(avatars[0]!.textContent).toBe('同'); expect(avatars[0]!.querySelector('img')).toBeNull()
})

it('saves and resets an uploaded avatar through the configuration editor and refreshes the member card', async () => {
  await render(<AgentProfilesSection />)
  await vi.waitFor(() => expect(container.querySelector('[aria-controls="agent-researcher"]')).not.toBeNull())
  await act(async () => (container.querySelector('[aria-controls="agent-researcher"]') as HTMLButtonElement).click())
  const file = container.querySelector<HTMLInputElement>('[aria-label="选择头像图片"]')!
  Object.defineProperty(file, 'files', { configurable: true, value: [new File([new Uint8Array(image())], '头像.png', { type: 'image/png' })] })
  await act(async () => file.dispatchEvent(new Event('change', { bubbles: true })))
  await vi.waitFor(() => expect(container.textContent).toContain('头像已保存。'))
  expect(container.querySelectorAll('[data-agent-id="researcher"] img')).toHaveLength(2)
  expect((await host.request('GET', 'agent-profiles')).body.find((agent: { id: string }) => agent.id === 'researcher').version).toBe(0)
  const reset = [...container.querySelectorAll('button')].find(button => button.textContent === '恢复默认')!
  await act(async () => reset.click())
  await vi.waitFor(() => expect(container.textContent).toContain('已恢复默认头像。'))
  expect(container.querySelector('[data-agent-id="researcher"] img')).toBeNull()
})

it('uses the master avatar in ordinary chat and the actual worker ID in task collaboration events', async () => {
  await save('orchestrator'); await save('analyst')
  const chat = await host.request('POST', 'conversations', { text: '问候' }, { 'idempotency-key': 'avatar-chat' })
  await vi.waitFor(() => expect(host.orchestrator.conversations.page(chat.body.conversation.id, 'local-owner').messages[0]?.reply).toBeTruthy())
  await render(<WorkspacePage conversationId={chat.body.conversation.id} onSelect={() => {}} />)
  await vi.waitFor(() => expect(container.querySelector('.fc-chat-avatar[data-agent-id="orchestrator"] img')).not.toBeNull())
  const group = host.engine.createTaskGroup({ title: '头像', goal: '按 ID 匹配', project_id: 'fixture-project' }, { actor: 'local-owner', idempotency_key: 'avatar-task' }).task
  host.store.cluster.events.add({ task_group_id: group.id, version: group.version, at: new Date().toISOString(), type: 'collaboration.reply',
    data: { agent_id: 'analyst', agent_name: '同名成员', role: 'analyst', text: '完成', state: 'ready' } })
  await render(<TaskConversation id={group.id} approvals={false} />)
  await vi.waitFor(() => expect(container.querySelector('.fc-chat-avatar[data-agent-id="analyst"] img')).not.toBeNull())
})
