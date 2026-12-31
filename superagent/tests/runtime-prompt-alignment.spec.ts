import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { agyNative } from '../src/executor/adapters/agy-native.ts'
import { agentInstructions } from '../src/executor/adapters/agent-instructions.ts'
import { executionInstructions, nativePrompt, NATIVE_INTERMEDIATE_INSTRUCTIONS, READONLY_EXECUTION_INSTRUCTIONS, CHAT_EXECUTION_INSTRUCTIONS, EXECUTION_INSTRUCTIONS, type NativeSession } from '../src/executor/adapters/native-session.ts'
import { VISIBLE_OUTPUT_PROTOCOL } from '../src/executor/adapters/visible-output.ts'
import { Store } from '../src/app/store.ts'
import { taskSteering } from '../src/cluster/steering.ts'
import { SINGLE_AGENT_INSTRUCTIONS } from '../src/executor/adapters/single-agent.ts'
import { MASTER_CHAT_INSTRUCTIONS, MASTER_TASK_MESSAGE_INSTRUCTIONS } from '../src/cluster/master-prompts.ts'
import { CONSULTATION_READONLY_INSTRUCTIONS, MEETING_READONLY_INSTRUCTIONS } from '../src/cluster/master-readonly.ts'
import { CONSULTATION_PROTOCOL } from '../src/cluster/consultations.ts'
import { HarnessTools, AgentsTools } from '../src/executor/adapters/dsh-runtime.ts'
import type { ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const sampleConfig = (role: string, id = role, runtime: ReasoningConfiguration['agent']['runtime'] = 'antigravity_cli'): ReasoningConfiguration => ({
  runtime: { version: 0, path: '', model: '', api_key_env: '' },
  agent: {
    id, version: 1, role, name: role === 'planner' ? '规划' : role === 'orchestrator' ? '总控' : '研究',
    description: '职责描述', enabled: true, runtime, model: 'test-model',
    agent_md: '自定义提示词规则', skills: [{ id: 's1', name: '核查技能', content: '保留来源' }], prompts: [{ id: 'p1', name: '风格', content: '简洁准确' }],
  },
})

it('13) aligns prompts across ordinary chat, meeting, consultation, and formal execution without contradicting host actions', () => {
  // Single-agent native ban explicitly permits host-structured actions
  expect(SINGLE_AGENT_INSTRUCTIONS).toContain('明确提供的结构化协作动作不受此原生工具限制')
  expect(SINGLE_AGENT_INSTRUCTIONS).not.toMatch(/consult_agents|invite_planner|request_team/)
  expect(SINGLE_AGENT_INSTRUCTIONS).not.toContain('所有工作由当前 Agent 自己完成')

  // Master chat instructions expose all 4 autonomous modes cleanly
  expect(MASTER_CHAT_INSTRUCTIONS).toContain('consult_agents')
  expect(MASTER_CHAT_INSTRUCTIONS).toContain('invite_planner')
  expect(MASTER_CHAT_INSTRUCTIONS).toContain('request_team')
  expect(MASTER_CHAT_INSTRUCTIONS).toContain('规划模式')
  expect(MASTER_TASK_MESSAGE_INSTRUCTIONS).toContain('invite_planner')
  expect(CONSULTATION_PROTOCOL).toContain('mode="continue"')
  expect(CONSULTATION_PROTOCOL).toContain('wait_consultations')

  // Meeting prompt preserves custom agent_md/skills/prompts and grants independent readonly investigation to BOTH planner and orchestrator
  for (const role of ['orchestrator', 'planner'] as const) {
    const cfg = { ...sampleConfig(role, role), prompt_purpose: 'meeting' as const }
    const text = agentInstructions(role, cfg)
    expect(text).toContain('自定义提示词规则')
    expect(text).toContain('Skill: 核查技能\n保留来源')
    expect(text).toContain('Prompt: 风格\n简洁准确')
    expect(text).toContain(MEETING_READONLY_INSTRUCTIONS)
    expect(text).toContain('不得派发正式执行任务、委派、代为授权或模拟他人发言')
    expect(text).toContain('实际测试仅可使用本轮明确开放的宿主测试工具')
    expect(text).not.toContain('meeting_test')
    expect(text).toContain('禁止直接调用原生业务命令')
    expect(text).not.toContain('本轮 Schema 提供')
  }

  // Consultation prompt preserves custom text and sets readonly non-delegating boundary
  const consultCfg = { ...sampleConfig('researcher', 'researcher'), prompt_purpose: 'consultation' as const }
  const consultText = agentInstructions('researcher', consultCfg)
  expect(consultText).toContain('自定义提示词规则')
  expect(consultText).toContain('Skill: 核查技能\n保留来源')
  expect(consultText).toContain(CONSULTATION_READONLY_INSTRUCTIONS)

  // executionInstructions distinguishes readonly investigation vs ordinary chat vs formal execution
  const baseSession: NativeSession = { directory: '.', read_only: false, network_access: true, event: () => {}, request: async () => ({}) }
  expect(executionInstructions({ ...baseSession, purpose: 'master_readonly', read_only: true, no_subagents: true })).toBe(READONLY_EXECUTION_INSTRUCTIONS)
  expect(executionInstructions({ ...baseSession, no_subagents: true })).toBe(CHAT_EXECUTION_INSTRUCTIONS)
  expect(executionInstructions({ ...baseSession, no_subagents: false })).toBe(EXECUTION_INSTRUCTIONS)
})

it('12, 13) keeps both DSH tool surfaces read-only and gates web access during investigation', async () => {
  const dir = tempDir('agents-readonly-')
  writeFileSync(join(dir, 'readme.txt'), 'hello readonly', 'utf8')
  for (const factory of [HarnessTools, AgentsTools]) for (const online of [true, false]) {
    const tools = await factory.create({
      directory: dir, purpose: 'master_readonly', permission_mode: online ? 'full' : 'ask',
      read_only: true, network_access: online, no_subagents: true, read_paths: [join(dir, 'readme.txt')],
      event: () => {}, request: async () => ({ decision: 'decline' }),
    }, new AbortController().signal)
    try {
      const names = tools.schemas().map(t => t.name)
      expect(names).toContain('read')
      expect(names.includes('web_fetch')).toBe(online)
      for (const name of ['write', 'edit', 'pwsh', 'bash']) expect(names).not.toContain(name)
      expect(JSON.stringify(await tools.execute('read-sample', 'read', { file_path: join(dir, 'readme.txt') }))).toContain('hello readonly')
    } finally { await tools.close() }
  }
})

it.each([false, true])('12, 13) restricts AGY investigations via native tools only, network_access=%s', async network_access => {
  const directory = tempDir('agents-agy-project-'), base = tempDir('agents-agy-cache-')
  const session: NativeSession = { directory, purpose: 'master_readonly', read_only: true, network_access,
    no_subagents: true, permission_mode: 'ask', event() {}, request: async () => ({ decision: 'decline' }) }
  const config = sampleConfig('planner'), signal = new AbortController().signal
  await agyNative('test', {}, signal, config, session, { binary: process.execPath, directory: base,
    prefix: [resolve('tests/fixtures/native-cli-server.mjs'), 'agy', network_access ? 'investigate-online' : 'investigate-offline'] })
  const files = readdirSync(base, { recursive: true, encoding: 'utf8' })
  expect(files.some(name => /hooks\.json|guard\.cjs/.test(name))).toBe(false)
  const profiles = files.filter(name => name.endsWith('.md'))
  expect(profiles).toHaveLength(1)
  const profile = readFileSync(join(base, profiles[0]!), 'utf8').split('---')[1]!
  expect(profile).toContain('excludeDefaultComponents: true')
  expect(profile).toContain('commandExecutionPolicy: off')
  expect(profile).toContain('subagent: false')
  expect(profile.match(/^tools: .*$/gm)).toEqual([network_access ? 'tools: [search_web]' : 'tools: [finish]'])
  expect(profile).not.toMatch(/write_file|run_command|invoke_subagent|read_url/)
})

it('14) clarifies mid-turn natural steering replies only for native tool sessions without restoring explicit message protocol', async () => {
  const delivery = nativePrompt(undefined, undefined, 'inst', { type: 'object' }, { purpose: 'chat' })
  expect(delivery.schemaText).toContain('自然语言')
  expect(delivery.schemaText).toContain('JSON Schema')
  expect(delivery.schemaText).not.toMatch(/emit_user_message|agents-message|\[AGENTS input_id=/)
  expect(NATIVE_INTERMEDIATE_INSTRUCTIONS).not.toMatch(/emit_user_message|agents-message|\[AGENTS input_id=/)
  expect(NATIVE_INTERMEDIATE_INSTRUCTIONS).toContain('无需为了回复而额外调用工具')
  expect(NATIVE_INTERMEDIATE_INSTRUCTIONS).toContain('继续尚未完成的原任务')
  expect(NATIVE_INTERMEDIATE_INSTRUCTIONS + delivery.schemaText).not.toMatch(/仍需继续调用工具|仍会继续调用工具|一并写入|下一次工具调用前/)

  const dir = tempDir('agents-native-steer-prompt-')
  const store = new Store(join(dir, 'state.sqlite'))
  try {
    const baseSession: NativeSession = { directory: dir, read_only: false, network_access: true, no_subagents: true, event: () => {}, request: async () => ({}) }
    const seen: { label: string; protocol?: string; visible: boolean }[] = []
    const makeAdapter = (intermediate: 'native' | 'explicit', label: string) => ({
      supportsSteering: true,
      capabilities: { steer: 'native' as const, intermediate, attribution: intermediate === 'native' ? 'unknown' as const : 'explicit' as const, streaming: false },
      async run(_role: any, _input: string, _schema: Record<string, unknown>, _signal: AbortSignal, config?: ReasoningConfiguration) {
        seen.push({ label, protocol: config?.context_protocol, visible: !!config?.visible_output })
        return { thread_id: 't1', turn_id: 'u1', output: { ok: true } }
      },
    })
    const run = (label: string, intermediate: 'native' | 'explicit', session?: NativeSession) => taskSteering(store).run(
      'conv-1', { agent_id: 'orchestrator', label, runtime: intermediate === 'native' ? 'antigravity_cli' : 'provider_api' }, () => {},
      makeAdapter(intermediate, label), ['orchestrator', '{"goal":"test"}', { type: 'object' }, new AbortController().signal,
        { ...sampleConfig('orchestrator'), context_protocol: 'base-proto' }, session],
    )

    await run('native-tool', 'native', baseSession)
    await run('native-text-only', 'native', undefined)
    await run('explicit-api', 'explicit', baseSession)

    const nativeTool = seen.find(item => item.label === 'native-tool')!
    expect(nativeTool.visible).toBe(false)
    expect(nativeTool.protocol).toContain(NATIVE_INTERMEDIATE_INSTRUCTIONS)
    expect(nativeTool.protocol).not.toMatch(/emit_user_message|agents-message/)

    const nativeTextOnly = seen.find(item => item.label === 'native-text-only')!
    expect(nativeTextOnly.visible).toBe(false)
    expect(nativeTextOnly.protocol).not.toContain(NATIVE_INTERMEDIATE_INSTRUCTIONS)

    const explicitApi = seen.find(item => item.label === 'explicit-api')!
    expect(explicitApi.visible).toBe(true)
    expect(explicitApi.protocol).toContain(VISIBLE_OUTPUT_PROTOCOL)
    expect(explicitApi.protocol).not.toContain(NATIVE_INTERMEDIATE_INSTRUCTIONS)
  } finally {
    store.close()
  }
})
