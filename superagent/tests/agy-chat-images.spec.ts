import { expect, it, vi } from 'vitest'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Conversations } from '../src/cluster/conversations.ts'
import { networkOnly } from '../src/cluster/operation-scope.ts'
import { readArtifact } from '../src/cluster/visuals.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { agyTools } from '../src/executor/adapters/agy-tool-policy.ts'
import type { Reasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { deliveryHost, deliveryIdentity } from './fixtures/task-delivery.ts'

// Exercise the real native adapter, stdio protocol, message-bound approval and image archival together.
it.each([
  ['ask', 'approve', 'draw'], ['auto', 'reject', 'draw'], ['full', undefined, 'draw'],
  ['full', undefined, 'offline'], ['full', undefined, 'edit'],
  ...process.platform === 'win32' ? [['ask', 'approve', 'develop'], ['auto', 'approve', 'develop'], ['full', undefined, 'develop']] as const : [],
] as const)('AGY chat images with %s, decision %s, scenario %s', async (permission_mode, decision, scenario) => {
  const h = deliveryHost({ run: async () => { throw new Error('Unexpected task') } }, undefined, true)
  const home = join(dirname(h.directory), 'profile')
  const file = join(home, '.gemini', 'antigravity-cli', 'brain', 'chat-image-session', 'circle_1001.gif')
  const controller = new AbortController()
  try {
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('HOME', home)
    vi.stubEnv('CLUSTER_HOST_TOOLS', '0')
    const cfg = h.settings.read()
    cfg.agents.find(agent => agent.id === 'orchestrator')!.runtime = 'antigravity_cli'
    cfg.runtimes.antigravity_cli = { version: 1, path: process.execPath, model: 'fixture', api_key_env: '' }
    h.store.set('cluster-configuration', cfg)
    const cli = new NativeCli('antigravity_cli', { binary: process.execPath, directory: home, timeout_ms: 12000,
      prefix: [resolve('tests/fixtures/agy-chat-images.mjs'), home, scenario] })
    const chats = new Conversations(h.store, h.effects, h.engine)
    const { conversation, sent_message_id } = chats.start({ text: 'Draw a circle', project_id: 'delivery-project',
      permission_mode, network_access: scenario !== 'offline' }, deliveryIdentity())
    const web: { method: string; params: Record<string, unknown> }[] = []
    const adapter: Reasoner = { async run(...args) {
      const session = args[5]!
      if (!session.direct_workspace) return cli.run(...args)
      expect(session.agy_chat_images).toBeUndefined()
      expect(agyTools(session, args[4])).not.toContain('generate_image')
      args[5] = { ...session, request(method, params, signal) {
        web.push({ method, params })
        return session.request(method, params, signal)
      } }
      return cli.run(...args)
    } }
    const { id, owner } = conversation
    const requests = () => chats.tools.state(id).requests
    const pending = chats.run(id, sent_message_id!, () => adapter, h.settings, controller.signal)
    try {
      if (decision) {
        await vi.waitFor(() => expect(requests()).toHaveLength(1), { timeout: 4000 })
        const approval = requests()[0]!
        expect(approval).toMatchObject({ message_id: sent_message_id, state: 'pending',
          params: { tool: 'generate_image', arguments: { ImageName: 'circle' } } })
        if (permission_mode === 'auto') expect(approval.params.review).toMatchObject({ decision: 'ask' })
        expect(existsSync(file)).toBe(false)
        chats.tools.answer(id, approval.id, { decision }, owner)
      }
      await pending
    } finally { controller.abort(); await pending }
    const message = chats.page(id, owner).messages[0]!
    expect(message.state, message.error).toBe('replied')
    expect(requests().map(item => item.state)).toEqual(decision ? [decision === 'approve' ? 'approved' : 'rejected'] : [])
    expect(web).toHaveLength(scenario === 'develop' ? 1 : 0)
    if (scenario === 'develop') {
      const { method, params } = web[0]!
      expect(params).toMatchObject({ tool: 'search_web', kind: 'fetch', arguments: { Query: 'circle' } })
      expect(networkOnly(method, params)).toBe(true)
      expect(networkOnly(method, { ...params, arguments: { Query: 'circle', output_path: '../other' } })).toBe(false)
    }
    expect(readdirSync(h.directory)).toEqual([])
    const generated = decision !== 'reject' && (scenario === 'draw' || scenario === 'develop')
    expect(existsSync(file)).toBe(generated)
    if (generated) {
      expect(message.blocks).toHaveLength(1)
      const artifact = message.blocks![0]!.artifact_id!
      expect(readArtifact(h.store, artifact, id, owner).media_type).toBe('image/gif')
      expect(message.reply).toBe(scenario === 'draw' ? '![circle](artifact:' + artifact + ')' : 'Done')
    } else {
      expect(message.reply).toContain('未获批准')
      expect(message.blocks).toBeUndefined()
    }
  } finally {
    vi.unstubAllEnvs()
    await h.close()
  }
}, 20000)
