import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LlmAdapter, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { DshInProcess } from '../src/executor/adapters/dsh-reasoner.ts'
import { ROLES } from '../src/cluster/model.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

// Replace only the model transport. The official Agent loop, tool plugins and filesystem execute normally.
vi.mock('../src/executor/adapters/dsh-runtime.ts', async original => {
  const actual = await original<typeof import('../src/executor/adapters/dsh-runtime.ts')>()
  return { ...actual, mountDsh: async (ctx: any, entries: [string, object][]) => {
    await actual.mountDsh(ctx, entries.filter(([name]) => name !== 'dsh-llm-deepseek-api-key'))
    if (entries.some(([name]) => name === 'dsh-llm-deepseek-api-key')) ctx.llm.registerAdapter(['deepseek-official'], new FixtureAdapter())
  } }
})
const observed: GenerateOptions[] = [], directories: string[] = []
/** Deterministic model stream drives the real native tool loop in isolated role workspaces. */
class FixtureAdapter extends LlmAdapter {
  private round = 0
  providerInfo(id: string) { return { id, name: 'Controlled transport' } }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    observed.push(options)
    const calls = [['glob', { pattern: '*.ts' }], ['grep', { pattern: 'role-marker', include: '*.ts' }], ['write', { file_path: 'role.txt', content: 'native-role-result' }]] as const
    const call = options.tools?.length ? calls[this.round++] : undefined
    if (call) {
      const id = ToolCallId(`call-${this.round}`), arguments_ = JSON.stringify(call[1])
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name: call[0], argumentsDelta: arguments_ }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: call[0], arguments: arguments_ } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } else {
      const text = JSON.stringify(options.tools?.length ? { state: 'ready', summary: 'checked native tools' } : { role: 'text', reply: 'checked text role' })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}
afterEach(() => { observed.length = 0; for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function configuration(role: string): ReasoningConfiguration {
  return { runtime: { version: 0, path: '', model: 'runtime-default', api_key_env: '' }, proxy: { mode: 'direct', url: '', no_proxy: '' },
    agent: { id: 'role-agent', version: 0, name: role, role, description: 'Role-specific duty', runtime: 'dsh', model: 'selected-role-model',
      agent_md: 'Configured agent instructions', enabled: true, skills: [], prompts: [] } }
}
it.each([...ROLES, '材料工程师'])('lets DSH act as %s through its official loop and native tools', async role => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-role-')); directories.push(directory)
  writeFileSync(join(directory, 'sample.ts'), 'role-marker')
  const event = vi.fn(), request = vi.fn(), signal = new AbortController().signal
  const result = await new DshInProcess({ apiKey: () => undefined, sessionsDirectory: join(directory, 'sessions'), timeout_ms: 10000 })
    .run(role, 'Complete the role work', {}, signal, configuration(role), { directory, read_only: false, network_access: true, no_subagents: true, event, request })
  expect(result.output).toMatchObject({ state: 'ready' }); expect(observed).toHaveLength(4)
  expect(observed.every(options => options.model === 'selected-role-model')).toBe(true)
  expect(JSON.stringify(observed[0]?.messages)).toContain(role); expect(JSON.stringify(observed[0]?.messages)).toContain('Role-specific duty')
  const names = observed[0]?.tools?.map(tool => tool.name)
  expect(names).toEqual(expect.arrayContaining(['glob', 'grep', 'ask_user_question', 'web_fetch']))
  expect(names).not.toContain('request_user_input'); expect(names).not.toContain('spawn_agent')
  expect(readFileSync(join(directory, 'role.txt'), 'utf8')).toBe('native-role-result')
  expect(event.mock.calls.filter(([type, value]) => type === 'native.tool' && value.status === 'completed')).toHaveLength(3)
})

it.each([...ROLES, '材料工程师'])('retains a tool-free planning/diagnostic path for DSH role %s', async role => {
  const result = await new DshInProcess({ apiKey: () => undefined, timeout_ms: 10000 })
    .run(role, 'Text-only check', {}, new AbortController().signal, configuration(role))
  expect(result.output).toMatchObject({ reply: 'checked text role' }); expect(observed).toHaveLength(1)
  expect(observed[0]?.tools ?? []).toHaveLength(0)
})
