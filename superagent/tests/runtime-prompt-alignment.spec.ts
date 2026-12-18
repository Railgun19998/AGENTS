import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { agentInstructions } from '../src/executor/adapters/agent-instructions.ts'
import { executionInstructions, nativePrompt, NATIVE_INTERMEDIATE_INSTRUCTIONS, READONLY_EXECUTION_INSTRUCTIONS, CHAT_EXECUTION_INSTRUCTIONS, EXECUTION_INSTRUCTIONS, type NativeSession } from '../src/executor/adapters/native-session.ts'
import { VISIBLE_OUTPUT_PROTOCOL } from '../src/executor/adapters/visible-output.ts'
import { Store } from '../src/app/store.ts'
import { taskSteering } from '../src/cluster/steering.ts'
import { SINGLE_AGENT_INSTRUCTIONS, agyChatGuard } from '../src/executor/adapters/single-agent.ts'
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
  expect(SINGLE_AGENT_INSTRUCTIONS).toContain('consult_agents')
  expect(SINGLE_AGENT_INSTRUCTIONS).toContain('invite_planner')
  expect(SINGLE_AGENT_INSTRUCTIONS).toContain('request_team')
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
    expect(text).toContain('不得执行任务、委派、代为授权或模拟他人发言')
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

it('12, 13) enforces readonly and network_access=false boundaries in DSH HarnessTools and Model API AgentsTools', async () => {
  const dir = tempDir('agents-tools-boundary-')
  writeFileSync(join(dir, 'readme.txt'), 'hello readonly', 'utf8')

  for (const factory of [HarnessTools, AgentsTools] as const) {
    // Online readonly session: read/search + web_fetch allowed; write/edit/pwsh/bash/request_user_input blocked!
    const onlineTools = await factory.create({
      directory: dir, purpose: 'master_readonly', permission_mode: 'full', read_only: true, network_access: true, no_subagents: true,
      event: () => {}, request: async () => ({ decision: 'decline' }),
    }, new AbortController().signal)
    try {
      const names = onlineTools.schemas().map(t => t.name)
      expect(names).toContain('read')
      expect(names).toContain('grep')
      expect(names).toContain('web_fetch')
      expect(names).not.toContain('write')
      expect(names).not.toContain('edit')
      expect(names).not.toContain('pwsh')
      expect(names).not.toContain('bash')
      expect(names).not.toContain('request_user_input')
      expect(names).not.toContain('ask_user_question')
    } finally { await onlineTools.close() }

    // Offline readonly session: web_fetch ALSO removed and blocked!
    const offlineTools = await factory.create({
      directory: dir, purpose: 'master_readonly', permission_mode: 'ask', read_only: true, network_access: false, no_subagents: true,
      event: () => {}, request: async () => ({ decision: 'decline' }),
    }, new AbortController().signal)
    try {
      const names = offlineTools.schemas().map(t => t.name)
      expect(names).toContain('read')
      expect(names).not.toContain('web_fetch')
      expect(names).not.toContain('write')
      expect(names).not.toContain('pwsh')
      expect(names).not.toContain('bash')
    } finally { await offlineTools.close() }
  }
})

it('12, 13) verifies AGY chat guard hook enforces readonly and blocks web tools when network_access=false', async () => {
  const dir = tempDir('agents-agy-guard-')
  const cacheDir = tempDir('agents-agy-cache-')
  // Stub agy binary script that prints the /hooks table format expected by verifyAgyHooks
  const stub = join(cacheDir, 'agy-stub.mjs')
  writeFileSync(stub, `
    import { readFileSync } from 'node:fs'
    import { join } from 'node:path'
    const addIdx = process.argv.indexOf('--add-dir')
    const hookDir = addIdx >= 0 ? process.argv[addIdx + 1] : ''
    const hooks = JSON.parse(readFileSync(join(hookDir, '.agents', 'hooks.json'), 'utf8'))
    for (const [name, cfg] of Object.entries(hooks)) {
      for (const entry of cfg.PreToolUse ?? []) {
        for (const hook of entry.hooks ?? []) {
          console.log([name, 'enabled', 'PreToolUse', entry.matcher, hook.type, hook.command].join('\\t'))
        }
      }
    }
  `, 'utf8')

  // Test offline master_readonly guard script directly
  const lease = await agyChatGuard(
    { directory: dir, purpose: 'master_readonly', read_only: true, network_access: false, no_subagents: true, event: () => {}, request: async () => ({}) },
    process.execPath, [stub], sampleConfig('planner', 'planner', 'antigravity_cli'), new AbortController().signal, cacheDir, 10000,
  )
  try {
    const guardScript = join(lease.directory, 'guard.cjs')
    const evalTool = (name: string) => JSON.parse(execFileSync(process.execPath, [guardScript], {
      input: JSON.stringify({ toolCall: { name } }), encoding: 'utf8',
    })).decision
    expect(evalTool('read_file')).toBe('allow')
    expect(evalTool('grep')).toBe('allow')
    expect(evalTool('write_file')).toBe('deny')
    expect(evalTool('run_command')).toBe('deny')
    expect(evalTool('invoke_subagent')).toBe('deny')
    expect(evalTool('web_search')).toBe('deny')
    expect(evalTool('read_url')).toBe('deny')
  } finally {
    await lease.close()
  }

  // Test online master_readonly guard allows web_search/read_url but still denies writes and subagents
  const onlineLease = await agyChatGuard(
    { directory: dir, purpose: 'master_readonly', read_only: true, network_access: true, no_subagents: true, event: () => {}, request: async () => ({}) },
    process.execPath, [stub], sampleConfig('planner', 'planner', 'antigravity_cli'), new AbortController().signal, cacheDir, 10000,
  )
  try {
    const guardScript = join(onlineLease.directory, 'guard.cjs')
    const evalTool = (name: string) => JSON.parse(execFileSync(process.execPath, [guardScript], {
      input: JSON.stringify({ toolCall: { name } }), encoding: 'utf8',
    })).decision
    expect(evalTool('read_file')).toBe('allow')
    expect(evalTool('web_search')).toBe('allow')
    expect(evalTool('read_url')).toBe('allow')
    expect(evalTool('write_file')).toBe('deny')
    expect(evalTool('invoke_subagent')).toBe('deny')
  } finally {
    await onlineLease.close()
  }
})

it('14) clarifies mid-turn natural steering replies only for native tool sessions without restoring explicit message protocol', async () => {
  const delivery = nativePrompt(undefined, undefined, 'inst', { type: 'object' }, { purpose: 'chat' })
  expect(delivery.schemaText).toContain('自然语言')
  expect(delivery.schemaText).toContain('JSON Schema')
  expect(delivery.schemaText).not.toMatch(/emit_user_message|agents-message|\[AGENTS input_id=/)
  expect(NATIVE_INTERMEDIATE_INSTRUCTIONS).not.toMatch(/emit_user_message|agents-message|\[AGENTS input_id=/)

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
