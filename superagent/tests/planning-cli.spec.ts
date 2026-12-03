/** Exercise the real CLI adapters against owned protocol children, without inference or project tools. */
import { afterEach, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { PlanningProbeActionSchema, PLANNING_PROBE_PROTOCOL } from '../src/cluster/planning-probe.ts'
import { PlanningWebActionSchema, PLANNING_WEB_PROTOCOL } from '../src/cluster/planning-web.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
const schema = { type: 'object', additionalProperties: false, properties: { response: {
  anyOf: [...PlanningProbeActionSchema.options.map(option => z.toJSONSchema(option)), z.toJSONSchema(PlanningWebActionSchema)],
} }, required: ['response'] }
it.each(['codex_app_server', 'antigravity_cli', 'claude_cli'] as const)('roundtrips read/search host actions through guarded %s and resumes the chosen model', async runtime => {
  const base = resolve('.cache'); mkdirSync(base, { recursive: true })
  const directory = mkdtempSync(join(base, 'planning-cli-')); directories.push(directory)
  const adapter = runtime === 'codex_app_server'
    ? new CodexReasoner({ directory, binary: process.execPath, prefix: [resolve('tests/fixtures/codex-server.mjs'), 'planning-host-action'], timeout_ms: 5000 })
    : runtime === 'antigravity_cli'
      ? new AgyReasoner({ directory, binary: process.execPath, prefix: [resolve('tests/fixtures/agy-vision-server.mjs'), 'planning-host-action'], timeout_ms: 5000 })
      : new NativeCli(runtime, { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', 'planning-host-action'], timeout_ms: 5000 })
  const config: ReasoningConfiguration = { runtime: { version: 0, path: '', model: 'other-model', api_key_env: '' },
    mode: 'plan', prompt_purpose: 'plan', context_protocol: PLANNING_PROBE_PROTOCOL + '\n' + PLANNING_WEB_PROTOCOL,
    text_session: { key: 'planning-host-action', started: () => {} },
    agent: { id: 'orchestrator', role: 'orchestrator', version: 0, name: 'Master', description: '', runtime, enabled: true,
      model: 'selected-vision-model', reasoning_effort: 'high', agent_md: '', skills: [], prompts: [] } }
  const signal = new AbortController().signal
  const first = await adapter.run('orchestrator', JSON.stringify({ phase: 'read' }), schema, signal, config)
  expect(first.output).toEqual({ response: { action: 'project_read', path: 'README.md', start_line: 1, lines: 10 } })
  const second = await adapter.run('orchestrator', JSON.stringify({ phase: 'web', project_probe_results: [{ result: { content: 'Strength=0\nUntested=null' } }] }),
    schema, signal, { ...config, text_session: { ...config.text_session!, id: first.thread_id } })
  expect(second.thread_id).toBe(first.thread_id)
  expect(second.output).toEqual({ response: { action: 'planning_web_search', query: 'public docs' } })
})
