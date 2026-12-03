/** Shared, presentation-only avatars; only small revision references are polled. */
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'
import { usePoll, type Call } from './api.ts'
import type { AvatarCatalog } from '../cluster/avatar-model.ts'

const Avatars = createContext<{ items: AvatarCatalog; reload: () => Promise<void> }>({ items: {}, reload: async () => {} })
export function AgentAvatarProvider({ call, children }: { call: Call; children: ReactNode }) {
  const { data, reload } = usePoll(() => call('GET agent-avatars'), [call], 15000)
  const value = useMemo(() => ({ items: data ?? {}, reload }), [data, reload])
  return <Avatars.Provider value={value}>{children}</Avatars.Provider>
}
export const useAgentAvatars = () => useContext(Avatars)
export function AgentAvatar({ agentId, name, size = 'small', className = '' }: {
  agentId?: string; name: string; size?: 'small' | 'card' | 'preview'; className?: string
}) {
  const { items } = useAgentAvatars(), revision = agentId ? items[agentId]?.revision : undefined
  const src = revision && agentId ? `/orchestrator/api/agent-profiles/${encodeURIComponent(agentId)}/avatar/preview?v=${revision}` : undefined
  const [failed, setFailed] = useState<string>()
  return <span className={`fc-agent-avatar ${className}`} data-size={size} data-agent-id={agentId} aria-hidden="true">
    {src && failed !== src ? <img src={src} alt="" width={256} height={256} onError={() => setFailed(src)} /> : Array.from(name.trim())[0] ?? 'A'}
  </span>
}
