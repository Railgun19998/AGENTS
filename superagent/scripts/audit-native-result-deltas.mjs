/** Measure synthetic host payloads in isolated SQLite; never invokes a model. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { Store } from '../src/app/store.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'

const base = resolve('.cache/native-result-deltas')
mkdirSync(base, { recursive: true })
const directory = mkdtempSync(join(base, 'audit-')), store = new Store(join(directory, 'state.sqlite'))
const evidence = { checked_at: new Date().toISOString(), model_calls: 0, real_qq_sends: 0, unit: 'UTF-16 characters in history_results JSON', runtimes: [] }
try {
  for (const runtime of ['antigravity_cli', 'codex_app_server', 'claude_cli', 'dsh', 'provider_api', 'local_api']) {
    const received = [], originals = []
    const configuration = { input_id: 'synthetic-plan', runtime: { version: 0, path: '', model: 'fixture', api_key_env: '' },
      agent: { id: 'master', version: 0, name: 'fixture', description: '', role: 'orchestrator', runtime, model: 'fixture', enabled: true, agent_md: '', skills: [], prompts: [] } }
    const adapter = { run: async (_role, text, _schema, _signal, selected) => {
      received.push(JSON.parse(text).history_results)
      const id = selected.text_session?.id ?? 'synthetic-' + runtime
      selected.text_session?.started(id)
      return { thread_id: id, turn_id: 'turn-' + received.length, output: {} }
    } }
    const results = []
    for (let index = 0; index < 6; index++) {
      if (index) results.push({ request: { action: 'read_history', source_ids: [index] }, result: { text: ('SYNTHETIC_SOURCE_' + index + ' measured=0; untested=null; ').repeat(50) } })
      originals.push(JSON.parse(JSON.stringify(results)))
      await persistentReasoner(store, runtime + ':master', adapter).run('orchestrator', JSON.stringify({ history_results: results }), {}, new AbortController().signal, configuration)
    }
    const api = runtime.endsWith('_api')
    assert.deepEqual(received.map(results => results.length), api ? [0, 1, 2, 3, 4, 5] : [0, 1, 1, 1, 1, 1])
    const inputChars = arrays => arrays.reduce((sum, results) => sum + JSON.stringify(results).length, 0)
    evidence.runtimes.push({ runtime, calls: 6, received_results: received.map(results => results.length),
      previous_result_chars: inputChars(originals), current_result_chars: inputChars(received) })
  }
  evidence.passed = true
  writeFileSync(join(base, 'payload-audit.json'), JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify(evidence))
} finally { store.close() }
