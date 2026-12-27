/** Independent DSH acceptance. No model shim, vendor account, network, production
 * workspace or provider adapter. Exercise the actual registered operations. */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { PlanningProbe } from '../src/cluster/planning-probe.ts'
import { routeInvestigation } from '../src/cluster/investigation-routing.ts'
import { HarnessTools } from '../src/executor/adapters/dsh-runtime.ts'
import { DshReasoner } from '../src/executor/adapters/dsh-reasoner.ts'
import type { NativeSession } from '../src/executor/adapters/native-session.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

const clean: (() => void | Promise<void>)[] = []
afterEach(async () => { for (const fn of clean.splice(0).reverse()) await fn(); vi.unstubAllEnvs() })
async function investigation() {
  const directory = mkdtempSync(join(tmpdir(), 'independent-dsh-'))
  clean.push(() => rmSync(directory, { recursive: true, force: true }))
  const controller = new AbortController(), signal = controller.signal
  const assertWork = () => signal.throwIfAborted()
  const session: NativeSession = { purpose: 'master_readonly', directory, network_access: false, read_only: true,
    permission_mode: 'ask', no_subagents: true, assertWork, event: vi.fn(), request: vi.fn(async () => ({ decision: 'decline' })) }
  const config: ReasoningConfiguration = { runtime: { path: '', model: 'same-model', version: 1, api_key_env: '' },
    agent: { id: 'analyst', name: 'analysis', role: 'analyst', model: 'same-model', runtime: 'dsh', version: 1,
      description: '', enabled: true, agent_md: '', prompts: [], skills: [] } }
  const probe = new PlanningProbe(directory, assertWork, signal, ['WITHHELD-CONTENT'])
  const host = vi.spyOn(probe, 'execute').mockRejectedValue(new Error('Unexpected host project operation'))
  const adapter = new DshReasoner({ apiKey: () => undefined, sessionsDirectory: directory })
  const route = routeInvestigation(adapter.capabilities.investigation, config, session, probe)
  const tools = await HarnessTools.create(route.session!, signal)
  clean.push(() => tools.close())
  const names = tools.ctx.tools.schemas().map(tool => tool.name).sort()
  expect(names).toEqual(['glob', 'grep', 'read'])
  expect(route.session!.investigation_tools!.definitions).toEqual([])
  const terminal: [string, string, boolean][] = []
  tools.ctx.on('tools/result', (exec, result) => { terminal.push([exec.callId, exec.name, result.isError]) })
  return { directory, tools, controller, host, terminal, session, scope: route.session!.investigation_tools!.dsh! }
}

it('compares every native line in order, verifies two files and correlates every terminal event', async () => {
  const h = await investigation()
  const rows = Array.from({ length: 6145 }, (_, i) => String(i + 1).padStart(5, '0') + '|材料🧪|' + 'q'.repeat(184) + '|' + (i === 6144 ? 'FINAL-SAMPLE' : 'body'))
  const text = rows.join('\r\n')
  const data = join(h.directory, 'data')
  mkdirSync(data)
  const source = join(data, 'actual.md')
  writeFileSync(source, text)
  writeFileSync(join(data, 'other.md'), 'OTHER-SAMPLE')
  const received: string[] = []
  const calls: [string, string, boolean][] = []
  const invoke = async (name: string, args: object): Promise<any> => {
    const id = 'independent-' + calls.length
    calls.push([id, name, false])
    const result = await h.tools.execute(id, name, args)
    expect(result.isError, result.error?.message).toBe(false)
    return result.value
  }
  expect((await invoke('glob', { pattern: '**/*.md' })).paths).toHaveLength(2)
  const search = await invoke('grep', { include: '*.md', pattern: 'FINAL-SAMPLE|OTHER-SAMPLE' })
  expect(search.matches.map((match: any) => match.lineNumber).sort((a: number, b: number) => a - b)).toEqual([1, 6145])
  while (received.length < rows.length) {
    const page = await invoke('read', { file_path: source, offset: received.length + 1, limit: 91 })
    expect(page.lines.length).toBeGreaterThan(0)
    for (const line of page.lines) {
      expect(line.number).toBe(received.length + 1)
      expect(line.text).toBe(rows[received.length])
      received.push(line.text)
    }
  }
  expect(calls.filter(([_, name]) => name === 'read')).toHaveLength(68)
  const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex')
  expect(digest(received.join('\r\n'))).toBe('b4af4ff9b1c17f1318a0ace3157dabc1485ccee06b5ed1b552901aedb2a28a88')
  expect(digest(readFileSync(source))).toBe(digest(received.join('\r\n')))
  expect((await invoke('read', { file_path: 'data/other.md' })).lines[0].text).toBe('OTHER-SAMPLE')
  expect(h.terminal).toEqual(calls)
  expect(h.host).not.toHaveBeenCalled()
  expect(h.session.request).not.toHaveBeenCalled()
}, 30000)

it('withholds one innocuous filename with sensitive content from glob, grep, read and stale project actions', async () => {
  const h = await investigation(), source = join(h.directory, 'apparently-safe.md')
  writeFileSync(source, 'front marker\n' + 'b'.repeat(131054) + 'WITHHELD-CONTENT')
  const denied: [string, object][] = [['glob', { pattern: '*.md' }], ['grep', { pattern: 'marker' }],
    ['read', { file_path: source, offset: 1, limit: 1 }], ['project_list', { path: '.' }], ['project_find', { path: '.', query: '.md' }],
    ['project_search', { path: '.', query: 'marker' }], ['project_read', { path: 'apparently-safe.md', start_line: 1, lines: 1 }]]
  for (const [name, args] of denied) {
    const result = await h.tools.execute('deny-' + name, name, args)
    expect(result.isError, name).toBe(true)
    expect(JSON.stringify(result)).not.toMatch(/apparently-safe\.md|front marker|WITHHELD-CONTENT/)
  }
  writeFileSync(source, 'replaced-after-failure')
  expect(h.host).not.toHaveBeenCalled()
})

it('suppresses the reply when the active investigation is disabled during a locked operation', async () => {
  const h = await investigation(), source = join(h.directory, 'checked.md')
  writeFileSync(source, 'never send this line')
  const original = h.scope.pin
  let entered = false
  h.scope.pin = async file => {
    const held = await original(file)
    expect(() => writeFileSync(source, 'replacement')).toThrow()
    entered = true
    vi.stubEnv('CLUSTER_INVESTIGATION_TOOLS', '0')
    return held
  }
  const result = await h.tools.execute('switch', 'read', { file_path: source })
  expect(entered).toBe(true)
  expect(result.isError).toBe(true)
  expect(JSON.stringify(result)).not.toContain('never send this line')
  writeFileSync(source, 'unlocked after refusal')
  expect(h.host).not.toHaveBeenCalled()
})
