import { expect, it } from 'vitest'
import { agyProfile, agyTools } from '../src/executor/adapters/agy-tool-policy.ts'
import { delegationTool } from '../src/executor/adapters/single-agent.ts'

it.each([false, true])('keeps chat tools independent of delegation, network=%s', network_access => {
  const tools = agyTools({ read_only: false, network_access })
  expect(tools).toEqual(['read_file', 'list_dir', 'grep_search', 'find_by_name',
    'edit_file', 'write_to_file', 'run_command', 'command_status', 'send_command_input',
    ...network_access ? ['generate_image', 'read_url_content', 'search_web'] : []])
  const profile = agyProfile('fixture', tools, 'synthetic')
  expect(profile).toContain('excludeDefaultComponents: true')
  expect(profile).toContain('commandExecutionPolicy: sandbox')
  expect(profile).toContain('subagent: false')
  expect(profile).toContain('inheritMcp: false')
  expect(profile).not.toMatch(/invoke_subagent|send_message|teamwork|run_workflow|hooks|call_mcp_tool|browser/)
  const read = agyTools({ read_only: true, network_access })
  for (const name of ['edit_file', 'write_to_file', 'run_command', 'send_command_input', 'generate_image']) expect(read).not.toContain(name)
  expect(agyProfile('fixture', read, 'test')).toContain('commandExecutionPolicy: off')
  const masterRead = agyTools({ purpose: 'master_readonly', read_only: false, network_access })
  expect(masterRead).not.toContain('generate_image')
})

it('keeps generate_image outside delegationTool guards', () => {
  expect(delegationTool('generate_image')).toBe(false)
  expect(delegationTool('invoke_subagent')).toBe(true)
})

it('never emits an empty allowlist that would restore default tools', () => {
  expect(() => agyProfile('empty', [], '')).toThrow('白名单不能为空')
  expect(agyProfile('text', ['finish'], 'synthetic')).toContain('tools: [finish]')
})
