import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { z } from 'zod'
import { formattedRun } from '../src/executor/adapters/output-format.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { VisualBlocksSchema } from '../src/cluster/visual-model.ts'
import { visibleReasoner } from '../src/executor/adapters/visible-output.ts'
const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
const schema = z.toJSONSchema(z.object({ state: z.enum(['ready', 'blocked', 'failed']), summary: z.string(), blocks: VisualBlocksSchema }).strict())
function setup(runtime: string, scenario: string, visible = false) {
  const directory = mkdtempSync(join(tmpdir(), 'output-format-')); directories.push(directory)
  const log = join(directory, 'submissions.jsonl'), options = { binary: process.execPath, prefix: [resolve('tests/fixtures/output-format-server.mjs'), runtime, scenario, log], directory, timeout_ms: 8000 }
  const reasoner = runtime === 'codex' ? new CodexReasoner(options) : new NativeCli(runtime === 'agy' ? 'antigravity_cli' : 'claude_cli', options)
  const phases: string[] = []
  const run = () => (visible ? visibleReasoner(reasoner) : reasoner).run('executor', 'Run exactly once.', schema, new AbortController().signal, visible ? {
    runtime: { version: 0, path: '', model: '', api_key_env: '' }, agent: { id: 'executor', version: 0, role: 'executor', name: 'Executor',
      description: '', runtime: 'antigravity_cli', model: '', enabled: true, agent_md: '', skills: [], prompts: [] }, visible_output: { input_id: 'original', emit() {} },
  } : undefined,
    { directory, read_only: false, network_access: true, permission_mode: 'ask', event: () => {}, activity: phase => phases.push(phase),
      request: async () => ({ decision: 'accept' }) })
  return { run, directory, phases, submissions: () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) }
}
it('repairs an AGY report with visible actions through an object-root schema without repeating execution', async () => {
  const h = setup('agy', 'repair', true), result = await h.run()
  expect(result.output).toMatchObject({ state: 'blocked', summary: '原记录为受阻。', blocks: [{ series: [{ values: [0, null] }] }] })
  expect(h.submissions()).toEqual([{ correction: false, toolsDisabled: false }, { correction: true, toolsDisabled: true }])
  expect(readFileSync(join(h.directory, 'executed.txt'), 'utf8')).toBe('one synthetic execution')
})
it.each(['codex', 'claude', 'agy'])('%s normalizes a visual report without another model submission', async runtime => {
  const h = setup(runtime, 'normalize'), result = await h.run()
  expect(result.thread_id).toBe('execution')
  expect(result.output).toMatchObject({ state: 'ready', blocks: [{ type: 'chart', series: [{ values: [0, null] }] }] })
  expect(h.submissions()).toEqual([{ correction: false, toolsDisabled: false }])
})
it.each(['codex', 'claude', 'agy'])('%s repairs only an invalid report with tools disabled', async runtime => {
  const h = setup(runtime, 'repair'), result = await h.run()
  expect(h.phases).toContain('running')
  expect(h.phases.at(-1)).toBe('report')
  expect(result.thread_id).toBe('execution')
  expect(result.output).toMatchObject({ state: 'blocked', summary: '原记录为受阻。', blocks: [{ series: [{ values: [0, null] }] }] })
  expect(h.submissions()).toEqual([{ correction: false, toolsDisabled: false }, { correction: true, toolsDisabled: true }])
  expect(readFileSync(join(h.directory, 'executed.txt'), 'utf8')).toBe('one synthetic execution')
})
it.each(['codex', 'claude', 'agy'])('%s stops after two report corrections without repeating execution', async runtime => {
  const h = setup(runtime, 'limit')
  await expect(h.run()).rejects.toThrow('3 次提交上限')
  expect(h.submissions()).toEqual([{ correction: false, toolsDisabled: false }, { correction: true, toolsDisabled: true }, { correction: true, toolsDisabled: true }])
})
it.each(['codex', 'claude', 'agy'])('%s refuses business tool requests during report correction', async runtime => {
  const h = setup(runtime, 'repair-tool')
  await expect(h.run()).rejects.toThrow(/工具|协议事件/)
  expect(h.submissions()).toHaveLength(2)
})

it.each(['project_list', 'project_read', 'project_find', 'project_search'])('does not resubmit a rejected %s as a formatting error', async action => {
  let submissions = 0
  const submit = async () => ({ thread_id: 'fixture', turn_id: String(++submissions), output: { response: { action, path: 'file' } } })
  await expect(formattedRun(schema, new AbortController().signal, 10000, undefined, undefined, submit, submit)).rejects.toThrow('未授权')
  expect(submissions).toBe(1)
})
