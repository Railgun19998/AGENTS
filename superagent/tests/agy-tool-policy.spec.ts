import { expect, it } from 'vitest'
import { agyBackgroundInstructions, agyProfile, agyTools } from '../src/executor/adapters/agy-tool-policy.ts'
import { delegationTool } from '../src/executor/adapters/single-agent.ts'

it('limits background cleanup advice to AGY sessions allowed to manage their own commands', () => {
  const scope = { read_only: false, network_access: false, formal_worker: true } as const
  const text = agyBackgroundInstructions(scope)
  for (const part of ['当前会话中由自己启动', '主动终止', '等待完成并核实结果', '不得误停用户或其他 Agent', '状态不明'])
    expect(text).toContain(part)
  expect(agyBackgroundInstructions({ ...scope, read_only: true })).toBe('')
  expect(agyBackgroundInstructions({ ...scope, purpose: 'master_readonly' })).toBe('')
  expect(agyBackgroundInstructions({ ...scope, peer_answer: true })).toBe('')
})

it.each([false, true])('keeps chat tools independent of delegation, network=%s', network_access => {
  const tools = agyTools({ read_only: false, network_access })
  expect(tools).toEqual(['read_file',
    'edit_file', 'write_to_file', 'run_command', 'command_status', 'send_command_input',
    ...network_access ? ['generate_image', 'search_web'] : []])
  const profile = agyProfile('fixture', tools, 'synthetic')
  expect(profile).toContain('excludeDefaultComponents: true')
  expect(profile).toContain('commandExecutionPolicy: sandbox')
  expect(profile).toContain('subagent: false')
  expect(profile).toContain('inheritMcp: false')
  expect(profile).not.toMatch(/invoke_subagent|send_message|teamwork|run_workflow|hooks|call_mcp_tool|browser/)
  const read = agyTools({ read_only: true, network_access })
  expect(read).toEqual(network_access ? ['search_web'] : ['finish'])
  for (const name of ['edit_file', 'write_to_file', 'run_command', 'send_command_input', 'generate_image']) expect(read).not.toContain(name)
  expect(agyProfile('fixture', read, 'test')).toContain('commandExecutionPolicy: off')
  const masterRead = agyTools({ purpose: 'master_readonly', read_only: false, network_access })
  expect(masterRead).toEqual(network_access ? ['search_web'] : ['finish'])
})

it.each([undefined, true] as const)('never restores retired lookups or grants MCP implicitly, agy_search=%s', agy_search => {
  const legacy = { read_only: true, network_access: false, agy_search }
  expect(agyTools(legacy)).toEqual(['finish'])
  const tools = agyTools({ ...legacy, agy_read: () => ({ close() {}, completed() { return true } }) })
  expect(tools).toEqual(['read_file'])
  const isolated = agyProfile('fixture', tools, 'test')
  expect(isolated).toContain('mcpServers: []')
  const hybrid = agyProfile('fixture', tools, 'test', ['agents_read'])
  expect(hybrid).toContain('mcpServers: [{"name":"agents_read"}]')
  for (const profile of [isolated, hybrid]) {
    expect(profile).toContain('tools: [read_file]')
    expect(profile).not.toMatch(/list_dir|find_by_name|grep_search|project_|invoke_subagent/)
  }
})

it('keeps generate_image outside delegationTool guards', () => {
  expect(delegationTool('generate_image')).toBe(false)
  expect(delegationTool('invoke_subagent')).toBe(true)
})

it('never emits an empty allowlist that would restore default tools', () => {
  expect(() => agyProfile('empty', [], '')).toThrow('白名单不能为空')
  expect(agyProfile('text', ['finish'], 'synthetic')).toContain('tools: [finish]')
})
