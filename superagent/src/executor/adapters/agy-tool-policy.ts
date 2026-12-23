/** Host-generated AGY profiles. Empty tool arrays can implicitly select defaults. */
import type { NativeSession } from './native-session.ts'

/** Reports failure to enforce the selected AGY tool profile. */
export class AgyProfileError extends Error {
  constructor(message: string, readonly reason: string) { super(message) }
}

export function agyTools(session: Pick<NativeSession, 'purpose' | 'read_only' | 'network_access'>) {
  const tools = ['read_file']
  if (session.purpose !== 'master_readonly') {
    tools.push('list_dir', 'grep_search', 'find_by_name')
    if (!session.read_only) {
      tools.push('edit_file', 'write_to_file', 'run_command', 'command_status', 'send_command_input')
      if (session.network_access) tools.push('generate_image')
    }
    if (session.network_access) tools.push('read_url_content')
  }
  if (session.network_access) tools.push('search_web')
  return tools
}

export function agyProfile(name: string, tools: string[], instructions: string) {
  if (!tools.length) throw new AgyProfileError('AGY 工具白名单不能为空。', '空白名单')
  return `---
name: ${name}
description: Host-scoped AGY session
mainAgent: true
subagent: false
excludeDefaultComponents: true
tools: [${tools.join(', ')}]
inheritMcp: false
mcpServers: []
skills: []
plugins: []
commandExecutionPolicy: ${tools.includes('run_command') ? 'sandbox' : 'off'}
---
${instructions}
`
}

