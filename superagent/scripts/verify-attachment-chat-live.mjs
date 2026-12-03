/** Isolated real AGY checks; reads synthetic files only and never sends QQ messages. */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { randomUUID, randomInt } from 'node:crypto'
import { createCanvas } from '@napi-rs/canvas'
import { clusterHost } from '../tests/fixtures/cluster.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'

const base = resolve('.cache/attachment-chat-live-' + Date.now()); mkdirSync(base, { recursive: true })
const get = async path => {
  const result = await fetch('http://127.0.0.1:4178/orchestrator/api/' + path, { headers: { 'x-orchestrator-request': '1' } })
  assert.equal(result.status, 200); return result.json()
}
const profiles = await get('runtime-profiles'), runtime = profiles.find(row => row.id === 'antigravity_cli')?.configuration
assert.ok(runtime?.path, 'An installed AGY runtime is required')
const harness = await get('harness-settings')
const h = clusterHost(); h.orchestrator.close()
const at = new Date().toISOString(), master = { id: 'orchestrator', version: 0, name: 'Master', description: '', role: 'orchestrator',
  runtime: 'antigravity_cli', model: '', enabled: true, agent_md: '', skills: [], prompts: [] }
h.store.set('cluster-configuration', { runtimes: { antigravity_cli: runtime }, harness, agents: [master] })
h.store.cluster.projects.add({ id: 'attachment-live-project', name: 'Synthetic attachment checks', owner: 'local-owner', created_at: at, working_directory: base })
const settings = new ClusterSettings(h.store), native = new NativeCli('antigravity_cli', { timeout_ms: 150000 })
const identity = () => ({ actor: 'local-owner', idempotency_key: randomUUID() })
const chat = h.orchestrator.conversations.create({ project_id: 'attachment-live-project' }, identity()).conversation
const evidence = { directory: base, synthetic: true, real_runtime: 'antigravity_cli', real_qq_account: false, calls: [], checks: [] }
let phase = '', injected, injectedAt, completedAt, confirmedAt
const injectedMarker = 'STEER' + randomInt(10000, 99999)
const adapter = { supportsSteering: true, run: async (role, input, schema, signal, config, session, observe) => {
  evidence.calls.push({ phase, attachments: (config.attachments ?? []).map(file => ({ id: file.id, kind: file.kind })), resumed: !!session?.resumed_thread })
  return native.run(role, input, schema, signal, config, { ...session, read_only: true, request: async () => ({ decision: 'decline' }),
    event: (type, data) => {
      session.event(type, data)
      if (phase === 'steer' && type === 'native.tool' && !injected) {
        injected = true; injectedAt = Date.now()
        h.orchestrator.conversations.send(chat.id, { text: `新的即时要求：停止剩余的读取，只回复 ${injectedMarker}，不用再调用工具。`, delivery: 'steer' }, identity())
      }
    },
  }, live => observe?.(live && { ...live, steer: async (text, files) => {
    const receipt = files?.length ? await live.steer(text, files) : await live.steer(text)
    if (receipt.state === 'delivered') confirmedAt = Date.now()
    else if (receipt.confirmation) void receipt.confirmation.then(ack => { if (ack.state === 'delivered') confirmedAt = Date.now() })
    return receipt
  } }))
} }
async function submit(text, attachment_ids = []) {
  const sent = h.orchestrator.conversations.send(chat.id, { text, attachment_ids, delivery: 'queue' }, identity())
  const message = sent.messages.at(-1)
  await h.orchestrator.conversations.run(chat.id, message.id, () => adapter, settings, AbortSignal.timeout(150000))
  const saved = h.orchestrator.conversations.page(chat.id, 'local-owner').messages.find(row => row.id === message.id)
  assert.equal(saved.state, 'replied', saved.error)
  return saved
}
try {
  const marker = 'CARD' + randomInt(10000, 99999), canvas = createCanvas(650, 220), ctx = canvas.getContext('2d')
  ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 650, 220); ctx.fillStyle = 'black'; ctx.font = 'bold 64px Arial'; ctx.fillText(marker, 45, 135)
  const file = await h.store.cluster.attachments.save({ name: 'card.png', data: canvas.toBuffer('image/png').toString('base64') }, 'local-owner')
  phase = 'image'
  const first = await submit('仅核对直接附入图片中的编号，reply 只写编号。不要调用工具；attachment_notes 保存读到的编号。', [file.id])
  assert.ok(first.reply.includes(marker), 'Image marker was not recognized')
  assert.ok(h.store.cluster.attachments.list(chat.id, 'local-owner')[0].observation?.summary.includes(marker), 'Same-call attachment observation is missing')
  evidence.checks.push({ kind: 'image', matched: true, same_call_observation: true })
  phase = 'text'
  const second = await submit('只用此前文字记录复述刚才识别的编号，不重读原图，不调用任何工具。')
  assert.ok(second.reply.includes(marker), 'Text handoff lost the observed marker')
  const call = evidence.calls.find(row => row.phase === 'text')
  assert.equal(call.attachments.length, 0); assert.equal(call.resumed, false)
  evidence.checks.push({ kind: 'text_handoff', zero_originals: true, retired_visual_session: true, marker_retained: true })
  for (let i = 1; i <= 5; i++) writeFileSync(resolve(base, `step-${i}.txt`), `Synthetic read-only step ${i}: ${randomInt(10000, 99999)}\n`)
  phase = 'steer'
  const third = await submit('本轮只做隔离的多步骤只读测试。请用 read_file 工具逐个读取当前工作目录 step-1.txt 到 step-5.txt，每次仅读一个文件；不使用命令，不写文件，不联网，不委派。全部读完只回复 INITIAL。若收到新用户要求立即按新要求调整后续步骤。')
  completedAt = Date.now()
  assert.ok(injectedAt && confirmedAt, 'No confirmed live steering receipt')
  assert.ok(third.reply.includes(injectedMarker), 'Live steering did not affect the original answer')
  const followup = h.orchestrator.conversations.page(chat.id, 'local-owner').messages.at(-1)
  assert.equal(followup.state, 'steered'); assert.equal(followup.steering.state, 'delivered')
  assert.ok(confirmedAt <= completedAt)
  evidence.checks.push({ kind: 'live_steer', original_reply_changed: true, confirmed: true, received_before_completion: true,
    followup_model_calls: evidence.calls.filter(row => row.phase === 'steer').length - 1 })
  evidence.passed = true
} catch (error) { evidence.passed = false; evidence.error = String(error); process.exitCode = 1 }
finally {
  h.close(); writeFileSync(resolve(base, 'evidence.json'), JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify({ passed: evidence.passed, checks: evidence.checks, error: evidence.error, evidence: resolve(base, 'evidence.json') }))
}
