/** Host-generated AGY profiles. Empty tool arrays can implicitly select defaults. */
import type { NativeSession } from './native-session.ts'

/** Reports failure to enforce the selected AGY tool profile. */
export class AgyProfileError extends Error {
  constructor(message: string, readonly reason: string) { super(message) }
}

/** Interactive writable workers use the ACP approval channel and systemPrompt.append.
 * Read-only and skip-permission grants need an explicit tool inventory before dispatch. */
export function agyScopedProfile(session: Pick<NativeSession, 'no_subagents' | 'delegation_policy' | 'permission_mode' | 'read_only'>) {
  return !!(session.no_subagents || session.delegation_policy && (session.read_only || session.permission_mode === 'full'))
}

export function agyTools(session: Pick<NativeSession, 'purpose' | 'read_only' | 'network_access' | 'investigation_tools' | 'agy_search'>) {
  if (session.investigation_tools) return session.investigation_tools.nativeRead ? ['read_file'] : ['finish']
  // AGY 1.6.4 still advertises retired lookups and URL reading at init.
  // Only a separately authorized agents_read binding supplies project lookups.
  const tools = ['read_file']
  if (session.purpose !== 'master_readonly' && !session.read_only) {
    tools.push('edit_file', 'write_to_file', 'run_command', 'command_status', 'send_command_input')
    if (session.network_access) tools.push('generate_image')
  }
  if (session.network_access) tools.push('search_web')
  return tools
}

export function agyProfile(name: string, tools: string[], instructions: string, mcpServers: string[] = []) {
  if (!tools.length) throw new AgyProfileError('AGY 工具白名单不能为空。', '空白名单')
  // AGY 1.6.4 silently skips the entire profile if a server is a bare string.
  // Name-only references bind to session/new or session/load, never an inherited server list.
  const servers = JSON.stringify(mcpServers.map(name => ({ name })))
  return `---
name: ${name}
description: Host-scoped AGY session
mainAgent: true
subagent: false
excludeDefaultComponents: true
tools: [${tools.join(', ')}]
inheritMcp: false
mcpServers: ${servers}
skills: []
plugins: []
commandExecutionPolicy: ${tools.includes('run_command') ? 'sandbox' : 'off'}
---
${instructions}
`
}

