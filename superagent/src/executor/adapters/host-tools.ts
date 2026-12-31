/** The transport owns IDs and arguments only. The bound host owns scope, validation and persistent receipts. */
import type { NativeSession } from './native-session.ts'
import { directFileTools } from './direct-files.ts'

export function hostDefinitions(session?: NativeSession) {
  const definitions = session?.host_tools?.definitions ?? []
  if (definitions.length && (session?.formal_worker && !directFileTools(session) || session?.peer_answer || new Set(definitions.map(d => d.name)).size !== definitions.length ||
      definitions.some(({ name }) => !/^agents_[a-z][a-z0-9_]*$/.test(name) || session?.investigation_tools?.definitions.some(d => d.name === name))))
    throw new Error('宿主工具与本轮权限或已登记工具冲突。')
  return definitions
}

export function isHostTool(session: NativeSession | undefined, name: string) {
  return !!session?.host_tools?.definitions.some(tool => tool.name === name)
}

export async function callHost(session: NativeSession, name: string, args: unknown, callId: string, thread: string) {
  session.assertWork?.()
  if (!session.host_tools || !hostDefinitions(session).some(tool => tool.name === name) ||
      typeof callId !== 'string' || !callId.trim() || callId.length > 256 || typeof thread !== 'string' || !thread.trim())
    throw new Error('调用标识无效或未登记该宿主工具。')
  return session.host_tools.execute(name, args, callId, thread)
}
export function failedReceipt(value: Record<string, unknown>) {
  return !!value.error || value.state === 'failed' || value.state === 'unknown'
}
