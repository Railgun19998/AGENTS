/** Exercise the explicit text-only API branch with a scripted model, retaining real host authorization. */
import { onTestFinished, vi } from 'vitest'
import type { Store } from '../../src/app/store.ts'
import { ClusterSettings } from '../../src/cluster/configuration.ts'
import { ProviderReasoner } from '../../src/executor/adapters/provider-reasoner.ts'
import type { Reasoner } from '../../src/executor/adapters/codex-reasoner.ts'

export function textFileApi(store: Store, reasoner: Reasoner, ids = ['orchestrator']) {
  const settings = new ClusterSettings(store)
  const models = ids.map(name => {
    const { id, version, ...fields } = settings.read().agents.find(agent => agent.id === name)!
    const model = fields.model || 'scripted-text-api'
    settings.saveAgent(id, { ...fields, runtime: 'local_api', model, expected_version: version },
      { actor: 'local-owner', idempotency_key: crypto.randomUUID() })
    return 'local_api:' + model
  })
  vi.stubEnv('CLUSTER_NO_FUNCTION_MODELS', JSON.stringify(models))
  const run = vi.spyOn(ProviderReasoner.prototype, 'run').mockImplementation((...args) => reasoner.run(...args))
  onTestFinished(() => { run.mockRestore(); vi.unstubAllEnvs() })
}
