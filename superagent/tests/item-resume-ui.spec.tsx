// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { PanelProvider } from '../src/client/provider.tsx'
import type { T } from '../src/client/text.ts'
import { WorkerSession } from '../src/client/worker-session.tsx'
import type { TaskGroupDetail } from '../src/cluster/model.ts'

it('requires a pinned review and explicit confirmation, and discards confirmation when the version changes', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const now = new Date().toISOString()
  const detail: TaskGroupDetail = {
    task: { id: 'task', owner: 'local-owner', title: '分项恢复', goal: '核实文件', created_at: now, updated_at: now, trigger_id: 'trigger',
      stage: 'waiting_input', version: 1, ticket_ids: ['a'], blocked_items: [{ kind: 'worker', ticket_id: 'a', step_id: 'step',
        assignment_id: 'attempt', reason: '等待处理', affected_steps: [], paths: [], resume_when: '核对后接续' }] },
    work_items: [{ id: 'a', title: '核对', role: 'executor', runtime: 'codex_app_server', attempts: 1, step_id: 'step' }],
    worker_sessions: [{ ticket_id: 'a', assignment_id: 'attempt', state: 'failed', resident: false, last_activity: now, reworks: 0, answers: 0 }],
    approvals: [], events: [], last_seq: 0,
  }
  const container = document.createElement('div'), root = createRoot(container)
  const button = (name: string) => [...container.querySelectorAll('button')].find(b => b.textContent === name)
  const render = async () => act(async () => root.render(<PanelProvider t={((key: string) => key) as T} loadState={false}>
    <WorkerSession ticket="a" detail={detail} />
  </PanelProvider>))
  const click = async (name: string) => act(async () => button(name)!.click())
  const tick = async () => act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  const posts: unknown[] = []
  let reads = 0
  vi.stubGlobal('fetch', async (path: string, init: RequestInit = {}) => {
    if (path.endsWith('/task-groups/task/resume-review/a')) {
      reads++
      return Response.json({ expected_version: detail.task.version, ticket_id: 'a', assignment_id: 'attempt', token: 'review-' + reads,
        source_id: 'original', legacy: true, pending: 3, unknown: 2, files: [{ path: 'test.kt', original_sha256: 'old-bytes', sha256: 'now-bytes' }] })
    }
    if (init.method === 'POST') posts.push({ path, body: JSON.parse(String(init.body)), key: new Headers(init.headers).get('idempotency-key') })
    return Response.json(detail)
  })
  try {
    await render()
    expect(reads).toBe(0)
    await click('核对并接续此项')
    for (const label of ['test.kt', 'old-bytes', 'now-bytes', '未结操作 3 项', '结果未知 2 项', '禁止重发未确认操作'])
      expect(container.textContent).toContain(label)
    expect(button('仅接续此工作项')?.disabled).toBe(true)
    await tick()
    detail.task.version++
    await render()
    expect(button('仅接续此工作项')).toBeUndefined()
    await click('重新核对')
    expect(button('仅接续此工作项')?.disabled).toBe(true)
    expect(posts).toEqual([])
    await tick()
    await click('仅接续此工作项')
    expect(posts).toEqual([{ path: '/orchestrator/api/task-groups/task/resume-item', key: expect.any(String), body: {
      expected_version: 2, ticket_id: 'a', assignment_id: 'attempt', token: 'review-2', confirmed: true,
    } }])
    expect(container.textContent).toContain('以新回合回执为准')
  } finally { act(() => root.unmount()); vi.unstubAllGlobals() }
})
