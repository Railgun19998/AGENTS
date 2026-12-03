/** Real ACP event probe in a new synthetic directory; never resumes user tasks or sends QQ. */
import { mkdirSync, writeFileSync, appendFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { NativeCli } from '../src/executor/adapters/cli-native.ts'
const directory = resolve('.cache/input-output-upgrade/agy-probe-' + Date.now()); mkdirSync(directory, { recursive: true })
const get = async path => { const r = await fetch('http://127.0.0.1:4178/orchestrator/api/' + path, { headers: { 'x-orchestrator-request': '1' } }); if (!r.ok) throw Error('Configuration read failed'); return r.json() }
const profiles = await get('runtime-profiles'), agents = await get('agent-profiles'), harness = await get('harness-settings')
const runtime = profiles.find(row => row.id === 'antigravity_cli').configuration
const agent = agents.find(row => row.id === 'orchestrator')
if (agent.runtime !== 'antigravity_cli') throw Error('Configured master is not AGY')
for (let i = 1; i <= 5; i++) writeFileSync(join(directory, `step-${i}.txt`), `Synthetic source ${i}: ${i * 137}. Strength=0; Untested=null.\n`)
const evidence = { directory, kind: 'real_acp_probe', model: agent.model, input_id: randomUUID(), input_at: new Date().toISOString(), chunks: [], native_events: [], synthetic: true, real_qq: false }
const trace = (kind, value) => appendFileSync(join(directory, 'protocol.jsonl'), JSON.stringify({ at: new Date().toISOString(), kind, ...value }) + '\n')
let live, injected = false, receipt
const config = { runtime, agent: { ...agent, agent_md: '仅进行这次合成只读验证，不委派。', prompts: [], skills: [] }, proxy: harness.proxy,
  prompt_purpose: 'chat', on_runtime_text: event => { const row = { at: new Date().toISOString(), ...event }; evidence.chunks.push(row); trace('text', row) } }
try {
  const result = await new NativeCli('antigravity_cli', { timeout_ms: 180000 }).run('orchestrator',
    '合成只读任务：使用read_file逐个读取当前目录step-1.txt到step-5.txt，每次只读一个。全部读完给出数字的合计并保留Strength=0与Untested=null。若中途收到即时问候，先作独立短答，再继续原任务。禁止命令、写入、联网与委派。',
    { type: 'object', properties: { title: { type: 'string' }, reply: { type: 'string' } }, required: ['title', 'reply'], additionalProperties: false }, AbortSignal.timeout(190000), config,
    { directory, read_only: true, no_subagents: true, network_access: false, permission_mode: 'auto', request: async () => ({ decision: 'decline' }), event: (type, data) => {
      evidence.native_events.push({ at: new Date().toISOString(), type }); trace('event', { type })
      if (type === 'native.tool' && live && !injected) {
        injected = true; evidence.steer_input_id = randomUUID(); evidence.steer_at = new Date().toISOString()
        receipt = live.steer('now 说一句你好。先单独回复“你好。”，然后继续原来的只读任务。').then(value => {
          trace('steer_receipt', { state: value.state, code: value.code }); evidence.written_at = new Date().toISOString()
          if (value.confirmation) return value.confirmation.then(ack => { evidence.ack_at = new Date().toISOString(); evidence.ack = ack })
          evidence.ack_at = new Date().toISOString(); evidence.ack = value
        })
      }
    } }, turn => { live = turn })
  await receipt; evidence.result = result.output; evidence.ended_at = new Date().toISOString(); evidence.success = true
} catch (error) { evidence.success = false; evidence.error = String(error); evidence.ended_at = new Date().toISOString(); await receipt?.catch(() => {}) }
finally {
  evidence.native_message_ids = [...new Set(evidence.chunks.map(chunk => chunk.message_id).filter(Boolean))]
  writeFileSync(join(directory, 'evidence.json'), JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify({ directory, success: evidence.success, injected, chunks: evidence.chunks.length, native_message_ids: evidence.native_message_ids, ack: evidence.ack?.state, error: evidence.error }))
}
