/** Reuse only the adapters' stateless, tool-free text branches, without a session or runtime lease. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexReasoner, type Reasoner } from '../executor/adapters/codex-reasoner.ts'
import { AgyReasoner } from '../executor/adapters/agy-reasoner.ts'
import { NativeCli } from '../executor/adapters/cli-native.ts'
import { DshReasoner } from '../executor/adapters/dsh-reasoner.ts'
import type { AuxiliaryRoute } from './auxiliary.ts'
import type { TokenCounts } from './token-usage.ts'
import type { Measured } from './auxiliary-usage.ts'

export async function auxiliaryNative(route: AuxiliaryRoute, instruction: string, input: string, schema: object | undefined,
  signal: AbortSignal, key: string | undefined, usage: Measured) {
  const directory = mkdtempSync(join(tmpdir(), 'agents-aux-'))
  const receipts = new Map<string, TokenCounts>()
  try {
    const adapter: Reasoner = route.runtime === 'codex_app_server' ? new CodexReasoner({ directory })
      : route.runtime === 'antigravity_cli' ? new AgyReasoner({ directory })
      : route.runtime === 'claude_cli' ? new NativeCli('claude_cli', { directory })
      : new DshReasoner({ apiKey: () => key })
    const output = schema ?? { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] }
    const result = await adapter.run('orchestrator', input, output as Record<string, unknown>, signal, {
      runtime: route.configuration, proxy: route.proxy, auxiliary_output_tokens: route.output_tokens,
      agent: { id: '', role: 'orchestrator', name: '', description: '', version: 0, enabled: true,
        runtime: route.runtime, model: route.model, reasoning_effort: route.effort, agent_md: '', prompts: [], skills: [] },
      auxiliary_instruction: instruction + (schema ? '' : ' 将结果置于 JSON 的 text 字段。'),
      on_token_usage(update) {
        if (update.counts && (update.kind === 'counter' || update.kind === 'request')) receipts.set(update.id, update.counts)
      },
    })
    return schema ? JSON.stringify(result.output) : (result.output as { text?: string })?.text
  } finally {
    for (const counts of receipts.values()) for (const field of ['input_tokens', 'output_tokens', 'cached_input_tokens'] as const) {
      if (counts[field] !== undefined) usage[field] = (usage[field] ?? 0) + counts[field]!
    }
    try { rmSync(directory, { recursive: true, force: true }) } catch { /* Only the private temp directory is disposable. */ }
  }
}
