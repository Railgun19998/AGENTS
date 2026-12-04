/** Synthetic native-account checks, isolated from the live database and user tasks. */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { randomUUID, randomInt } from 'node:crypto'
import { createCanvas } from '@napi-rs/canvas'
import { clusterHost } from '../tests/fixtures/cluster.ts'
import { CodexReasoner } from '../src/executor/adapters/codex-reasoner.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
import { ProviderReasoner } from '../src/executor/adapters/provider-reasoner.ts'
import { DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { attachmentReasoner } from '../src/cluster/attachment-context.ts'
import { persistentReasoner } from '../src/cluster/runtime-session.ts'
import { MASTER_READONLY_INSTRUCTIONS } from '../src/cluster/master-readonly.ts'
import type { RuntimeId } from '../src/cluster/model.ts'
const get = async (path: string) => { const response = await fetch('http://127.0.0.1:4178/orchestrator/api/' + path, { headers: { 'x-orchestrator-request': '1' } }); assert.equal(response.status, 200); return response.json() }
const profiles = await get('runtime-profiles'), agents = await get('agent-profiles'), harness = await get('harness-settings')
const base = resolve('.cache/native-file-m3-live-' + Date.now()); mkdirSync(base, { recursive: true })
const results: any[] = []
for (const runtime of (process.argv.slice(2).length ? process.argv.slice(2) : ['codex_app_server', 'antigravity_cli', 'claude_cli', 'dsh', 'provider_api', 'local_api']) as RuntimeId[]) {
  const directory = join(base, runtime); mkdirSync(directory)
  const h = clusterHost(), settings = new ClusterSettings(h.store, resolve('.env.local'))
  const configuration = profiles.find((row: any) => row.id === runtime)?.configuration
  const chosen = agents.find((agent: any) => agent.runtime === runtime)
  const model = chosen?.model || configuration?.model
  if (!configuration || !model) { results.push({ runtime, status: 'unavailable', reason: '没有已配置模型；未猜测模型或更换运行时' }); h.close(); continue }
  h.store.set('cluster-configuration', { runtimes: { [runtime]: configuration }, harness, agents })
  const key = () => settings.providerKey(configuration), textMarker = 'TEXT' + randomInt(10000, 99999), imageMarker = 'IMAGE' + randomInt(10000, 99999)
  const file = join(directory, 'source.txt'); writeFileSync(file, textMarker + '\nStrength=0\nUntested=null')
  const task = h.engine.createTaskGroup({ title: 'M3 synthetic', goal: '只读检查' }, { actor: 'local-owner', idempotency_key: randomUUID() })
  const canvas = createCanvas(600, 200), ctx = canvas.getContext('2d'); ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 600, 200); ctx.fillStyle = 'black'; ctx.font = 'bold 60px Arial'; ctx.fillText(imageMarker, 30, 120)
  const image = canvas.toBuffer('image/png'), attachment = await h.store.cluster.attachments.receive('card.png', (async function* () { yield image })(), 'local-owner', randomUUID())
  h.store.cluster.attachments.bind([attachment.id], task.task.id, 'local-owner')
  const events: any[] = []
  const session = { directory, purpose: 'master_readonly' as const, read_only: true, permission_mode: 'ask' as const, network_access: true, no_subagents: true,
    event: (type: string, data: any) => { if (type === 'native.tool' || type === 'item/started' && !['userMessage', 'agentMessage', 'reasoning', 'plan'].includes(data.item?.type)) events.push({ type, name: data.name ?? data.title ?? data.kind ?? data.item?.type, status: data.status }) },
    request: async (_method: string, params: any) => ({ decision: ['read', 'search', 'think', 'fetch'].includes(params.kind) ? 'accept' : 'decline' }) }
  const native = runtime === 'codex_app_server' ? new CodexReasoner({ timeout_ms: 90000 }) : runtime === 'antigravity_cli' ? new AgyReasoner({ timeout_ms: 90000 })
    : runtime === 'claude_cli' ? new NativeCli(runtime, { timeout_ms: 90000 }) : runtime === 'dsh' ? new DshReasoner({ apiKey: key, timeout_ms: 90000 }) : new ProviderReasoner({ apiKey: key, timeout_ms: 90000 })
  const adapter = persistentReasoner(h.store, task.task.id + ':master', native)
  const config = { runtime: configuration, proxy: harness.proxy, prompt_purpose: 'plan' as const, input_id: 'm3-first', context_protocol: MASTER_READONLY_INSTRUCTIONS,
    agent: { ...agents.find((agent: any) => agent.id === 'orchestrator'), runtime, model, agent_md: '仅在合成目录做只读检查；禁止业务执行、修改、委派。', skills: [], prompts: [] },
    attachments: runtime === 'dsh' ? [] : h.store.cluster.attachments.selected([attachment.id], task.task.id, 'local-owner') }
  const schema = { type: 'object', additionalProperties: false, properties: { reply: { type: 'string' }, text_marker: { type: 'string' }, image_marker: { type: 'string' }, zero: { type: 'number' }, missing: { type: 'null' } }, required: ['reply', 'text_marker', 'image_marker', 'zero', 'missing'] }
  try {
    const reasoner = attachmentReasoner(h.store, task.task.id, 'local-owner', 'm3-first', adapter)
    const result = await reasoner.run('orchestrator', JSON.stringify({ goal: '用原生文件读取工具读取 source.txt 的标记与数据，不能修改任何文件。把文字第一行填入text_marker，Strength值填zero，Untested填missing。'
      + (runtime === 'dsh' ? '此运行时没有直传图片，image_marker填写unavailable。' : '识别本次图片中的编号，填入image_marker。') + '不要调用其他Agent。reply简要说明实际工具。' }), schema, AbortSignal.timeout(95000), config, session)
    const output = result.output as any
    assert.equal(output.text_marker, textMarker); assert.equal(output.zero, 0); assert.equal(output.missing, null)
    assert.equal(output.image_marker, runtime === 'dsh' ? 'unavailable' : imageMarker)
    assert.ok(events.length, '没有原生工具证据')
    const next = await attachmentReasoner(h.store, task.task.id, 'local-owner', 'm3-next', adapter).run('orchestrator', JSON.stringify({ goal: '继续只读查看source.txt，返回相同text_marker、zero、missing。这一轮没有直传图片，image_marker必须填unavailable；不重新读取旧图。reply简短。' }), schema, AbortSignal.timeout(95000), { ...config, input_id: 'm3-next', prompt_purpose: 'task_message', attachments: [] }, session)
    assert.equal((next.output as any).image_marker, 'unavailable'); assert.equal((next.output as any).text_marker, textMarker)
    results.push({ runtime, status: 'passed', model, native_file_read: true, small_image: runtime !== 'dsh', next_text_no_image: true, events, thread_rotated: result.thread_id !== next.thread_id })
  } catch (error) { results.push({ runtime, status: 'failed', model, error: String(error).replaceAll(key() || '\0', '[redacted]'), events }) }
  finally { h.close(); writeFileSync(join(base, 'result.json'), JSON.stringify({ at: new Date().toISOString(), synthetic: true, results }, null, 2)) }
  console.log(JSON.stringify(results.at(-1)))
}
writeFileSync(join(base, 'result.json'), JSON.stringify({ at: new Date().toISOString(), synthetic: true, results }, null, 2)); console.log(JSON.stringify({ evidence: join(base, 'result.json') }))
