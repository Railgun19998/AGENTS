import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
import type { ReasoningConfiguration, MasterPromptPurpose } from '../src/cluster/configuration-model.ts'
import type { LiveTurn } from '../src/executor/adapters/codex-reasoner.ts'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
const image = { id: 'image', name: 'card.png', kind: 'image' as const, media_type: 'image/png', bytes: 5, sha256: 'hash', created_at: '', data: 'aW1hZ2U=' }
const pdf = { ...image, id: 'pdf', name: 'scan.pdf', kind: 'pdf' as const, media_type: 'application/pdf', data: 'cGRm',
  pages: [1, 2].map(page => ({ page, data: Buffer.from('page-' + page).toString('base64'), width: 100, height: 100, text: '' })) }
function configuration(purpose: MasterPromptPurpose = 'plan'): ReasoningConfiguration {
  return { runtime: { version: 0, path: '', model: 'runtime-model', api_key_env: '' }, mode: 'plan', prompt_purpose: purpose,
    agent: { id: 'orchestrator', version: 0, role: 'orchestrator', name: 'Master', description: '', runtime: 'antigravity_cli', enabled: true,
      model: 'selected-vision-model', reasoning_effort: 'high', agent_md: '', skills: [], prompts: [] }, attachments: [image, pdf] }
}
function fixture(scenario = 'success') {
  const directory = mkdtempSync(join(tmpdir(), 'planning-vision-')); directories.push(directory)
  return { directory, reasoner: new AgyReasoner({ directory, binary: process.execPath, prefix: [resolve('tests/fixtures/agy-vision-server.mjs'), scenario], timeout_ms: 5000 }) }
}
it.each(['plan', 'task_message', 'diagnostic', 'chat'] as const)('reuses ACP image and PDF blocks in guarded %s calls', async purpose => {
  const { directory, reasoner } = fixture()
  const result = await reasoner.run('orchestrator', 'Read supplied sources', {}, new AbortController().signal, configuration(purpose))
  expect(result.output).toMatchObject({ images: [image.data, ...pdf.pages.map(page => page.data)] })
  const workspace = join(directory, readdirSync(directory).find(name => name.startsWith('agy-') && name !== 'agy-rules-v1')!), prompt = JSON.parse(readFileSync(join(workspace, 'prompt-1.json'), 'utf8'))
  expect(prompt.prompt[0].text).toContain('scan.pdf')
  expect(prompt.prompt.slice(1).map((block: any) => block.mimeType)).toEqual(['image/png', 'image/png', 'image/png'])
  const rules = join(directory, 'agy-rules-v1', readdirSync(join(directory, 'agy-rules-v1')).find(name => name.startsWith('v1-'))!)
  const profile = readFileSync(join(rules, '.agents/agents/cluster-text.md'), 'utf8')
  expect(profile.split('---')[1]?.match(/^tools:.*$/gm)).toEqual(['tools: [finish]'])
})
it('accepts later image guidance in the same ACP session even when planning started with text', async () => {
  const { reasoner } = fixture('guidance'), config = { ...configuration(), attachments: [] }
  let active!: LiveTurn
  const running = reasoner.run('orchestrator', 'Start with text', {}, new AbortController().signal, config, undefined, turn => { if (turn) active = turn })
  await vi.waitFor(() => expect(active).toBeDefined())
  const receipt = await active.steer('Read the added image', [image, pdf])
  expect(receipt.state).toBe('queued')
  await expect(receipt.confirmation).resolves.toMatchObject({ state: 'delivered' })
  await expect(running).resolves.toMatchObject({ thread_id: 'vision-session', output: { turns: 2, images: [image.data, ...pdf.pages.map(page => page.data)] } })
})
it('loads the saved native session without changing the selected model or effort', async () => {
  const { reasoner } = fixture(), started = vi.fn()
  const config = { ...configuration('task_message'), text_session: { id: 'vision-session', key: 'stable', started } }
  await expect(reasoner.run('orchestrator', 'Follow up', {}, new AbortController().signal, config)).resolves.toMatchObject({ thread_id: 'vision-session' })
  expect(started).toHaveBeenCalledWith('vision-session')
})
it.each(['plan', 'task_message'] as const)('ignores replayed tool records before a text-only %s prompt', async purpose => {
  const { directory, reasoner } = fixture(), started = vi.fn()
  const config = { ...configuration(purpose), attachments: [], text_session: { id: 'vision-session', key: 'stable', started } }
  await expect(reasoner.run('orchestrator', 'New message', {}, new AbortController().signal, config)).resolves.toMatchObject({
    thread_id: 'vision-session', output: { reply: 'vision accepted', images: [], turns: 1 },
  })
  const prompt = JSON.parse(readFileSync(join(directory, 'agy-stable', 'prompt-1.json'), 'utf8'))
  expect(prompt.prompt).toHaveLength(1)
  expect(prompt.prompt[0].text).toContain('New message')
  expect(started).toHaveBeenCalledWith('vision-session')
})
it.each(['tool', 'tool-update', 'permission'])('refuses ACP %s requests without opening business tools or approval', async scenario => {
  await expect(fixture(scenario).reasoner.run('orchestrator', 'Read', {}, new AbortController().signal, configuration())).rejects.toThrow('无工具推理')
})
it.each(['tool', 'tool-update', 'permission'])('still refuses current ACP %s requests after replayed history', async scenario => {
  const config = { ...configuration('task_message'), text_session: { id: 'vision-session', key: 'stable', started: vi.fn() } }
  const { directory, reasoner } = fixture(scenario)
  await expect(reasoner.run('orchestrator', 'New message', {}, new AbortController().signal, config)).rejects.toThrow('无工具推理')
  expect(existsSync(join(directory, 'agy-stable', 'prompt-1.json'))).toBe(true)
})
it.each(['missing-profile', 'missing-text-profile', 'no-image'])('withholds the goal when the %s capability is unavailable', async scenario => {
  const textOnly = scenario === 'missing-text-profile'
  const { directory, reasoner } = fixture(textOnly ? 'missing-profile' : scenario)
  const config = textOnly ? { ...configuration(), attachments: [] } : configuration()
  await expect(reasoner.run('orchestrator', 'Private goal', {}, new AbortController().signal, config)).rejects.toThrow(scenario === 'no-image' ? '未声明支持图片' : '尚未发送')
  expect(readdirSync(directory).some(name => existsSync(join(directory, name, 'prompt-1.json')))).toBe(false)
})
it.each(['plan', 'task_message'] as const)('passes Claude original image and PDF sources in tool-free %s', async purpose => {
  const adapter = new NativeCli('claude_cli', { binary: process.execPath, prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'claude', 'text-image'], timeout_ms: 5000 })
  const config = configuration(purpose); config.agent.runtime = 'claude_cli'
  await expect(adapter.run('orchestrator', 'Read supplied sources', {}, new AbortController().signal, config)).resolves.toMatchObject({ output: { reply: 'tool-free text' } })
})
it.each(['plan', 'task_message'] as const)('passes Codex original image and PDF sources in tool-free %s', async purpose => {
  const { directory } = fixture()
  const adapter = new CodexReasoner({ directory, binary: process.execPath, prefix: [resolve('tests/fixtures/codex-server.mjs'), 'vision-pages'], timeout_ms: 5000 })
  const config = configuration(purpose); config.agent.runtime = 'codex_app_server'
  await expect(adapter.run('orchestrator', 'Read supplied sources', {}, new AbortController().signal, config)).resolves.toMatchObject({ output: { reply: 'ready' } })
})
it.each(['plan', 'task_message'] as const)('reports the DSH image limitation explicitly in %s without switching models', async purpose => {
  const config = configuration(purpose); config.agent.runtime = 'dsh'
  await expect(new DshReasoner({ apiKey: () => undefined }).run('orchestrator', 'Read supplied sources', {}, new AbortController().signal, config)).rejects.toThrow('尚未接入 DSH')
})
