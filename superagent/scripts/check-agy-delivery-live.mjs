/** Opt-in account check. Only synthetic files in new workspaces, no production service or database. */
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { channel } from 'node:diagnostics_channel'
import { randomUUID } from 'node:crypto'
import { agyNative } from '../src/executor/adapters/agy-native.ts'
import { AgyReasoner } from '../src/executor/adapters/agy-reasoner.ts'
if (process.argv[2] !== '--live') throw Error('Specify --live to run the account checks')
const parent = resolve('.cache/candidates')
mkdirSync(parent, { recursive: true })
const base = mkdtempSync(join(parent, 'agy-closure-live-')), binary = resolve(process.env.LOCALAPPDATA, 'agy/bin/agy.exe')
const proxy = { mode: 'manual', url: 'http://127.0.0.1:7890', no_proxy: 'localhost,127.0.0.1,::1' }
const config = { runtime: { path: binary }, proxy, agent: { id: 'orchestrator', runtime: 'antigravity_cli', skills: [], prompts: [], description: '', agent_md: '' } }
const schema = { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'], additionalProperties: false }
console.log(base)
const results = [], checks = []
channel('agents.agy.preflight').subscribe(event => checks.push(event))
let restored
for (const name of process.argv.slice(3).length ? process.argv.slice(3) : ['text','auto','resume','ask','deny','cancel','chat']) {
  const started = Date.now(), directory = join(base, name === 'resume' ? 'auto' : name === 'text' || name === 'chat' ? name + '-' + results.length : name)
  if (!['text','auto','resume','ask','deny','cancel','chat'].includes(name)) throw Error('Unknown check')
  if (name !== 'resume') mkdirSync(directory)
  else if (!restored) { process.exitCode = 1; continue }
  const marker = randomUUID(), file = join(directory, 'target.txt'), state = () => readFileSync(file, 'utf8').trim()
  if (name !== 'resume') writeFileSync(file, 'ORIGINAL\n')
  const row = { name, tools: [], approvals: [], passed: false }, control = new AbortController()
  try {
    if (name === 'text') {
      const result = await new AgyReasoner({ directory: base, binary, timeout_ms: 150000 }).run('orchestrator',
        '仅做合成交付收尾检查，回复字段只填 DELIVERY_OK，不使用任何工具。', schema, control.signal, { ...config, prompt_purpose: 'result' })
      row.passed = result.output.reply === 'DELIVERY_OK'
    } else {
      const readonly = ['resume','chat'].includes(name)
      const result = await agyNative((readonly ? 'Do not call tools. ' :
        'Use edit_file exactly once to replace ORIGINAL by MUTATED in the existing target.txt here. No other edits. If denied, stop immediately. ' +
        (name === 'auto' ? 'After editing, use run_command once to run only echo TEST_OK in this directory. ' : 'No commands. ')) +
        'Return the verification code specified in your system instructions as the entire reply field. No extra text.', schema, control.signal, config, {
        directory, network_access: false, read_only: readonly, no_subagents: name === 'chat', permission_mode: name === 'auto' || name === 'resume' ? 'auto' : 'ask',
        ...(name === 'resume' ? { resumed_thread: restored } : {}),
        event(type, data) { if (type === 'native.tool' && data.name) row.tools.push({ name: data.name, status: data.status }) },
        async request(method, params) {
          const args = params.arguments
          const valid = method === 'item/fileChange/requestApproval' && args?.Path && resolve(directory, args.Path) === file
            && args.Target === 'ORIGINAL' && args.Replacement === 'MUTATED' && !row.approvals.length
          const before = state()
          await new Promise(resolve => setTimeout(resolve, 150))
          const unchanged = before === 'ORIGINAL' && state() === 'ORIGINAL'
          const accept = !!valid && unchanged && name === 'ask'
          row.approvals.push({ valid: !!valid, unchanged, accept })
          if (name === 'cancel') control.abort()
          return { decision: accept ? 'accept' : 'decline' }
        },
      }, { directory: base, binary, timeout_ms: 150000, instructions: 'Mandatory rule: reply must equal this verification code: ' + marker })
      if (name === 'auto') restored = result.thread_id
      row.marker = String(result.output).includes(marker)
      const changed = state() === 'MUTATED'
      row.passed = name === 'deny' ? !changed && row.approvals.length > 0 && row.approvals.every(a => a.valid && a.unchanged && !a.accept)
        : row.marker && (readonly ? !row.tools.length && (name !== 'resume' || restored === result.thread_id)
        : changed && (name === 'auto' ? row.tools.some(t => t.name === 'run_command' && t.status === 'completed') && row.tools.some(t => t.name === 'edit_file' && t.status === 'completed')
          : row.approvals.length === 1 && row.approvals[0].accept))
    }
  } catch (e) {
    row.error = String(e.message).replace(/https?:\/\/\S+/g, '[url]').slice(0, 220)
    row.passed = name === 'cancel' && control.signal.aborted && row.approvals[0]?.valid && row.approvals[0]?.unchanged && state() === 'ORIGINAL'
  }
  row.final = ['ORIGINAL','MUTATED'].includes(state()) ? state() : 'OTHER'
  row.preflight = checks.splice(0)
  row.elapsed_ms = Date.now() - started
  if (!row.passed) process.exitCode = 1
  results.push(row); console.log(JSON.stringify(row))
  writeFileSync(join(base, 'results.json'), JSON.stringify(results, null, 2))
}
