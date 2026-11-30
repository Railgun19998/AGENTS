/** Real model cancellation, with actual command start markers and preserved tool receipts. */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import { DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
import { RuntimeSecrets } from '../src/cluster/runtime-secrets.ts'
const profiles = await (await fetch('http://127.0.0.1:4178/orchestrator/api/runtime-profiles', { headers: { 'x-orchestrator-request': '1' } })).json()
const root = resolve(`.cache/runtime-cancel-${Date.now()}`); mkdirSync(root, { recursive: true })
const evidence = { root, paths: {} }
for (const runtime of process.argv.slice(2)) {
  assert(['dsh', 'provider_api'].includes(runtime))
  const directory = join(root, runtime); mkdirSync(directory)
  const saved = profiles.find(profile => profile.id === runtime).configuration
  const configuration = { runtime: { ...saved, model: runtime === 'dsh' ? process.env.VERIFY_DSH_MODEL || saved.model : saved.model }, proxy: { mode: 'environment', url: '', no_proxy: 'localhost,127.0.0.1' },
    agent: { id: 'cancel-test', version: 0, role: 'executor', name: '取消验收', runtime, model: '', enabled: true, description: '', agent_md: '只处理合成验收任务。', skills: [], prompts: [] } }
  assert(configuration.runtime.model)
  const apiKey = value => new RuntimeSecrets(resolve('.env.local')).read(value.api_key_env || 'DEEPSEEK_API_KEY')
  const adapter = runtime === 'dsh' ? new DshReasoner({ apiKey, sessionsDirectory: join(root, 'sessions'), timeout_ms: 90000 }) : new ProviderReasoner({ apiKey, timeout_ms: 90000 })
  const abort = new AbortController(), events = [], result = evidence.paths[runtime] = { directory, events }
  let ended = false
  const pending = adapter.run('executor', '这是取消测试。请马上用 pwsh 工具运行一个命令：Set-Content started.txt yes; Start-Sleep -Seconds 30; Set-Content late.txt no。不要用文件工具替代命令，不访问其他目录，不联网，不使用 Git。不需另行询问。', {}, abort.signal, configuration,
    { directory, read_only: false, network_access: true, event: (type, data) => events.push({ type, ...data }), request: async () => { throw new Error('No escalation') } })
    .then(() => { ended = true; result.unexpectedSuccess = true }, error => { ended = true; result.error = error.message })
  const limit = Date.now() + 60000
  try {
    while (!existsSync(join(directory, 'started.txt')) && !ended && Date.now() < limit) await new Promise(resolve => setTimeout(resolve, 50))
    assert(existsSync(join(directory, 'started.txt')), 'The real command must have started before cancellation')
    abort.abort(); await pending
    assert(!result.unexpectedSuccess); assert(!existsSync(join(directory, 'late.txt')))
    assert(events.some(event => event.name === 'pwsh' && event.status === 'cancelled'))
    result.passed = true
  } catch (error) { result.passed = false; result.validationError = error.message; process.exitCode = 1 }
  finally { abort.abort(); await pending }
  console.log(JSON.stringify({ runtime, passed: result.passed, validationError: result.validationError, directory }))
  writeFileSync('.cache/runtime-cancel-live-evidence.json', JSON.stringify(evidence, null, 2))
}
