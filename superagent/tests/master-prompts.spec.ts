import { CONSULTATION_READONLY_INSTRUCTIONS } from '../src/cluster/master-readonly.ts'
import { expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { agentInstructions } from '../src/executor/adapters/agent-instructions.ts'
import { defaultAgentMd, masterAgentMd, roleInstructions, COMMUNICATION_INSTRUCTIONS } from '../src/cluster/agent-defaults.ts'
import { MASTER_BASE_INSTRUCTIONS, MASTER_CHAT_INSTRUCTIONS, MASTER_DELIVERY_STATUS_INSTRUCTIONS, MASTER_PLAN_DELIVERY_INSTRUCTIONS, masterControlInstructions } from '../src/cluster/master-prompts.ts'
import { SINGLE_AGENT_INSTRUCTIONS } from '../src/executor/adapters/single-agent.ts'
import { ROLE_DESCRIPTIONS, type ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

const legacy = readFileSync(new URL('./fixtures/legacy-master-agent.md', import.meta.url), 'utf8').trimEnd()
const configuration = (): ReasoningConfiguration => ({ runtime: { version: 0, path: '', model: '', api_key_env: '' },
  agent: { id: 'orchestrator', version: 1, role: 'orchestrator', name: '总控', description: ROLE_DESCRIPTIONS.orchestrator!,
    enabled: true, runtime: 'antigravity_cli', model: 'native-test-model', agent_md: legacy, skills: [], prompts: [] } })

it('leaves verifier selection to the master in a single short planning rule', () => {
  expect(MASTER_PLAN_DELIVERY_INSTRUCTIONS).toBe('根据任务需要决定是否安排独立 verifier，并在计划中体现。')
})

it('describes both verification gates and keeps the timeout limits in the offered controls', () => {
  for (const text of [MASTER_DELIVERY_STATUS_INSTRUCTIONS, masterControlInstructions(['dispatch_verification'])!]) {
    for (const term of ['verifying', 'waiting_input', '验收阻塞', 'available_controls', '每个计划哈希最多一次']) expect(text).toContain(term)
  }
  const resume = masterControlInstructions(['resume_stalled'])!
  expect(resume).toContain('单项2次、计划3次')
  expect(resume).toContain('总时限到达或启动重试已处理时不得自主恢复')
})

it('recognizes the complete old generated default without mutating the profile or copying model metadata into instructions', () => {
  const config = configuration(), before = structuredClone(config), text = agentInstructions('orchestrator', config)
  expect(masterAgentMd(config.agent)).toBe(defaultAgentMd(config.agent))
  expect(config).toEqual(before)
  expect(text.split(MASTER_BASE_INSTRUCTIONS)).toHaveLength(2)
  expect(text).not.toContain('native-test-model')
  expect(text).not.toContain('计划步骤填写对应 agent_id')
  expect(text).not.toContain(COMMUNICATION_INSTRUCTIONS)
})

it('preserves custom text and deliberate repeated instructions verbatim, including attachments', () => {
  const config = configuration()
  config.agent.agent_md = '猫猫风格\n\n' + MASTER_BASE_INSTRUCTIONS
  config.agent.skills = [{ id: 's', name: '来源', content: '原文 0 / null' }]
  config.agent.prompts = [{ id: 'p', name: '语言', content: '简体中文' }]
  const text = agentInstructions('orchestrator', config)
  expect(text).toContain(config.agent.agent_md)
  expect(text).toContain(config.agent.description)
  expect(text).toContain('Skill: 来源\n原文 0 / null')
  expect(text).toContain('Prompt: 语言\n简体中文')
  expect(masterAgentMd({ ...config.agent, agent_md: legacy + '\n保留这一行手写要求' })).toBe(legacy + '\n保留这一行手写要求')
})

it('does not guess that a stale or edited profile is a shipped default', () => {
  const config = configuration()
  expect(masterAgentMd({ ...config.agent, description: '用户改了职责' })).toBe(legacy)
  expect(masterAgentMd({ ...config.agent, model: 'another-model' })).toBe(legacy)
})

it.each(['researcher', 'executor', 'analyst', 'document_builder', 'verifier', 'reporter', '材料核查'])('isolates %s professional rules from routing and scenario protocols', role => {
  const config = configuration()
  Object.assign(config.agent, { role, agent_md: '手写专业规则', description: '核对试验条件', skills: [{ id: 's', name: '资料', content: '实测值' }] })
  config.agent.prompts = [{ id: 'p', name: '顺序', content: '最后' }]
  const standard = roleInstructions(role)
  for (const agent_md of ['手写专业规则', standard, '']) {
    config.agent.agent_md = agent_md
    for (const consultation of [false, true]) {
      if (consultation) config.prompt_purpose = 'consultation'
      else delete config.prompt_purpose
      const text = agentInstructions(role, config)
      expect(text).toBe([agent_md || standard, 'Skill: 资料\n实测值', 'Prompt: 顺序\n最后',
        consultation ? CONSULTATION_READONLY_INSTRUCTIONS : COMMUNICATION_INSTRUCTIONS].join('\n\n'))
      expect(text).not.toMatch(/核对试验条件|native-test-model|接入与模型|工作与交付|Codex App Server|RUNTIME_INSTRUCTIONS/)
      if (consultation) expect(text).not.toContain(COMMUNICATION_INSTRUCTIONS)
    }
  }
})

it.each(['memory', 'project_memory', 'format_correction'] as const)('isolates %s instructions from persona, skills and planning', prompt_purpose => {
  const config = configuration()
  config.prompt_purpose = prompt_purpose
  config.agent.agent_md = '只处理本轮给定资料'
  config.agent.skills = [{ id: 's', name: '无关工具', content: '不要泄漏到专用会话' }]
  expect(agentInstructions('orchestrator', config)).toBe('只处理本轮给定资料')
})

it.each(['permission_review', 'self_check'] as const)('gives %s a dedicated role without the saved planning/persona instructions', prompt_purpose => {
  const config = configuration(); config.prompt_purpose = prompt_purpose
  const text = agentInstructions('orchestrator', config)
  expect(text).not.toContain(legacy)
  expect(text).not.toContain(MASTER_BASE_INSTRUCTIONS)
  expect(text).toContain(prompt_purpose === 'permission_review' ? '风险审查器' : '可达性检查')
})

it('includes only the host-offered task controls, preserving the approval and resume distinctions', () => {
  const stopped = masterControlInstructions(['replan'])!
  expect(stopped).toContain('重启已停止任务')
  expect(stopped).not.toContain('approve_')
  expect(stopped).not.toContain('resume：')
  const approval = masterControlInstructions(['approve_plan', 'approve_plan_and_execution'])!
  expect(approval).toContain('暂不执行')
  expect(approval).toContain('且已准备执行范围')
  expect(masterControlInstructions([])).toBeUndefined()
})

it('keeps single-agent guard focused on native subagent tools without contradicting host delegation or planning mode', () => {
  expect(SINGLE_AGENT_INSTRUCTIONS).toContain('request_team')
  expect(SINGLE_AGENT_INSTRUCTIONS).not.toContain('无需开启正式计划')
  expect(SINGLE_AGENT_INSTRUCTIONS).not.toContain('所有工作由当前 Agent 自己完成')
  expect(MASTER_CHAT_INSTRUCTIONS).toContain('规划模式')
  expect(MASTER_CHAT_INSTRUCTIONS).toContain('会议室')
})
