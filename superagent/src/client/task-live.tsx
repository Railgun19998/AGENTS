/** A conversation and its controls share one event-free task snapshot. */
import { createContext, useContext, type ReactNode } from 'react'
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import type { TaskGroupDetail } from '../cluster/model.ts'

export const taskPollDelay = (data?: TaskGroupDetail) => data && !data.work_time?.active && !data.task.pending_revision && ['completed', 'cancelled', 'replied', 'self_checked'].includes(data.task.stage)
  && !data.native_requests?.some(request => request.source === 'orchestrator' && request.state === 'pending')
  && !['queued', 'running'].includes(data.task.planning?.state ?? '') ? 15000 : 1000
type Snapshot = { id: string; data?: TaskGroupDetail; error?: Error; reload: () => Promise<void> }
const TaskLive = createContext<Snapshot | undefined>(undefined)

export function useTaskLive(id: string) {
  const shared = useContext(TaskLive), { call } = usePanel()
  const poll = usePoll(() => call('GET task-groups/:id', { id, query: { view: 'live' } }), [id], shared?.id === id ? null : taskPollDelay)
  return shared?.id === id ? shared : { id, ...poll }
}
export function TaskLiveProvider({ id, children }: { id: string; children: ReactNode }) {
  const shared = useContext(TaskLive), { call } = usePanel()
  const poll = usePoll(() => call('GET task-groups/:id', { id, query: { view: 'live' } }), [id], shared?.id === id ? null : taskPollDelay)
  return <TaskLive.Provider value={shared?.id === id ? shared : { id, ...poll }}>{children}</TaskLive.Provider>
}
