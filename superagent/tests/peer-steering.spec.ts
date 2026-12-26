/** The same live input text has different attribution depending on the host-only source. */
import { expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../src/app/store.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { CodexReasoner, type LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'
import type { ProgressUpdate } from '../src/cluster/progress-broadcast.ts'

for (const runtime of ['codex_app_server', 'antigravity_cli', 'claude_cli'] as const) {
  it.each(['member', 'user'])(`attributes ${runtime} %s guidance without treating a peer question as a user interruption`, async source => {
    const directory = mkdtempSync(join(tmpdir(), 'peer-steering-')), store = new Store(join(directory, 'test.sqlite'))
    const cli = resolve('tests/fixtures/native-cli-server.mjs')
    const adapter = runtime === 'codex_app_server'
      ? new CodexReasoner({ prefix: [resolve('tests/fixtures/native-codex-server.mjs'), 'steer-commentary'], timeout_ms: 7000 })
      : new NativeCli(runtime, { prefix: runtime === 'claude_cli' ? [cli, 'claude', 'guidance-text'] : [cli, 'agy', 'natural-guided'], timeout_ms: 7000 })
    const updates: ProgressUpdate[] = []
    let sent!: ReturnType<LiveTurn['steer']>
    const text = '你在干什么？'
    try {
      const result = await persistentReasoner(store, 'task:worker:maker:build', adapter)
        .run('executor', '{}', {}, new AbortController().signal, {
          agent: { runtime, id: 'maker', version: 1, name: '作者', role: 'executor', enabled: true, model: '',
            description: '', agent_md: '', prompts: [], skills: [] },
          runtime: { version: 1, path: process.execPath, model: '', api_key_env: '' },
          on_progress: row => updates.push(row),
        }, { directory, read_only: false, network_access: runtime !== 'codex_app_server', permission_mode: 'ask',
          event() {}, request: async () => ({ decision: 'decline' }) }, turn => {
          if (turn) sent = turn.steer(text, undefined, source === 'member' ? { original: text, peer_question: true } : { original: text })
        })
      const receipt = await sent
      expect((receipt.state === 'queued' ? await receipt.confirmation : receipt)?.state).toBe('delivered')
      expect(result.output).toMatchObject({ state: 'ready' })
      const rows = updates.filter(update => update.kind !== 'thinking')
      expect(rows.map(row => row.kind)).toEqual([source === 'member' ? 'progress' : 'native_message'])
    } finally {
      store.close()
      rmSync(directory, { recursive: true, force: true })
    }
  })
}
