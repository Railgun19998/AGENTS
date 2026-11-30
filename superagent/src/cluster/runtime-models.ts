/** Native CLI catalogs only; never infer account access from a static model list. */
import type { RuntimeId } from './model.ts'
import type { ProxySettings, RuntimeConfiguration, RuntimeModels } from './configuration-model.ts'
import { codexModels } from '../executor/adapters/codex-models.ts'
import { dshModels } from '../executor/adapters/dsh-reasoner.ts'
import { claudeModels, agyModels } from '../executor/adapters/cli-models.ts'

export async function runtimeModels(id: RuntimeId, configuration: RuntimeConfiguration, proxy: ProxySettings, model = ''): Promise<RuntimeModels> {
  if (id === 'codex_app_server') return codexModels(configuration.path, proxy)
  if (id === 'dsh') return dshModels(configuration, proxy)
  if (id === 'claude_cli') return claudeModels(configuration.path, proxy)
  if (id === 'antigravity_cli') return agyModels(configuration, proxy, model)
  throw new Error('该运行时尚未接入模型列表。')
}
