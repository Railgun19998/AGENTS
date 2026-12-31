import { CONSULTATION_READONLY_INSTRUCTIONS } from '../src/cluster/master-readonly.ts'
import { expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { agentInstructions } from '../src/executor/adapters/agent-instructions.ts'
import { defaultAgentMd, masterAgentMd, roleInstructions, workerAgentMd, COMMUNICATION_INSTRUCTIONS, PLANNER_DEFAULT_INSTRUCTIONS } from '../src/cluster/agent-defaults.ts'
import { MASTER_BASE_INSTRUCTIONS, MASTER_CHAT_INSTRUCTIONS, MASTER_DELIVERY_STATUS_INSTRUCTIONS, MASTER_PLAN_DELIVERY_INSTRUCTIONS,
  MASTER_RESULT_INSTRUCTIONS, RESULT_REPORTING_INSTRUCTIONS, masterControlInstructions, masterChatInstructions,
  masterTaskInstructions, MEETING_DISCUSSION_RULE, MASTER_TASK_MESSAGE_INSTRUCTIONS, MASTER_STOPPED_INSTRUCTIONS } from '../src/cluster/master-prompts.ts'
import { SINGLE_AGENT_INSTRUCTIONS } from '../src/executor/adapters/single-agent.ts'
import { ROLE_DESCRIPTIONS, type ReasoningConfiguration } from '../src/cluster/configuration-model.ts'

const legacy = readFileSync(new URL('./fixtures/legacy-master-agent.md', import.meta.url), 'utf8').trimEnd()
const configuration = (): ReasoningConfiguration => ({ runtime: { version: 0, path: '', model: '', api_key_env: '' },
  agent: { id: 'orchestrator', version: 1, role: 'orchestrator', name: '总控', description: ROLE_DESCRIPTIONS.orchestrator!,
    enabled: true, runtime: 'antigravity_cli', model: 'native-test-model', agent_md: legacy, skills: [], prompts: [] } })

it('keeps host control rules unique and omits unavailable tools and empty-field instructions from public text', () => {
  const task = masterTaskInstructions({ forward: false, planner: false, control: false })
  const chat = masterChatInstructions({ consult_agents: { available: false } })
  expect(task).not.toMatch(/invite_planner|forward|available_controls|replan|target_id/)
  expect(chat).not.toMatch(/consult_agents|request_team|invite_planner|available_agents/)
  expect(masterChatInstructions({ invite_planner: { available: true } })).toContain('invite_planner')
  expect(masterControlInstructions(['pause', 'pause'])!.split('pause：')).toHaveLength(2)
  const rules = [MASTER_TASK_MESSAGE_INSTRUCTIONS, MASTER_RESULT_INSTRUCTIONS, MASTER_STOPPED_INSTRUCTIONS,
    MASTER_DELIVERY_STATUS_INSTRUCTIONS, RESULT_REPORTING_INSTRUCTIONS].join('\n')
  expect(rules).not.toMatch(/先说结论|短答不套模板|Markdown 标题|加粗|无遗留|control=null|为 null|空 questions/)
  expect(RESULT_REPORTING_INSTRUCTIONS).toMatch(/风险.*未验证/)
})

it('uses the selected planner once and keeps the discussion protocol out of both role templates and formal plans', () => {
  const config = configuration()
  const old = '你是规划 Agent。在会议室中具有独立判断能力，可直接与用户交流，也可以按需与总控探讨需求、技术路线、风险与验收标准。不存在审批总控或强制轮流发言的要求；信息充足时可直接提交成熟规划供用户确认，需要用户决策时立即等待用户，普通交流无需生成正式规划。不代替用户决策，不派发或执行任务。' + MEETING_DISCUSSION_RULE
  Object.assign(config.agent, { role: 'planner', agent_md: old })
  expect(workerAgentMd(config.agent)).toBe(PLANNER_DEFAULT_INSTRUCTIONS)
  expect(workerAgentMd({ ...config.agent, agent_md: old + ' ' })).toBe(old + ' ')
  for (const prompt_purpose of ['meeting', 'meeting_plan'] as const) {
    const text = agentInstructions('planner', { ...config, prompt_purpose })
    expect(text.split(PLANNER_DEFAULT_INSTRUCTIONS)).toHaveLength(2)
    expect(text).not.toContain(MEETING_DISCUSSION_RULE)
  }
})

it.each(['orchestrator', 'planner', 'researcher', 'executor', 'analyst', 'document_builder', 'verifier', 'reporter', '材料核查'])(
  'keeps %s repeated user-supplied content, order, whitespace and separate member profiles', role => {
    for (const id of ['A', 'B']) {
      const config = configuration(), md = '  独立设置-' + id + '\n'
      const repeated = ['first', 'second'].map(id => ({ id, name: '同名', content: '  重复原文\n' }))
      Object.assign(config.agent, { role, id, agent_md: md, skills: repeated, prompts: repeated })
      if (role === 'planner') config.prompt_purpose = 'meeting'
      const text = agentInstructions(role, config)
      expect(text).toContain([md, ...['Skill', 'Skill', 'Prompt', 'Prompt'].map(item => item + ': 同名\n  重复原文\n')].join('\n\n'))
      expect(text).not.toContain('独立设置-' + (id === 'A' ? 'B' : 'A'))
    }
  })

it('only upgrades literal old custom defaults and never touches the authorized copy', () => {
  const cfg = configuration(), role = '材料核查'
  const old = '你是“材料核查”角色的子 Agent。根据职责描述和任务要求完成专业工作，明确输入、方法、产物与验收证据；超出职责或缺少资料时向总控说明。'
  Object.assign(cfg.agent, { role, agent_md: old })
  expect(workerAgentMd(cfg.agent)).toBe(defaultAgentMd(cfg.agent))
  expect(workerAgentMd({ ...cfg.agent, agent_md: old + '。' })).toBe(old + '。')
  expect(agentInstructions(role, { ...cfg, ticket_id: 'approved' })).toContain(old)
})

it('leaves verifier selection to the master in a single short planning rule', () => {
  expect(MASTER_PLAN_DELIVERY_INSTRUCTIONS).toBe('根据任务需要决定是否安排独立 verifier，并在计划中体现。')
})

it('leaves delivery judgment to the master while preserving real failures, authorization and registration', () => {
  const delivery = MASTER_DELIVERY_STATUS_INSTRUCTIONS
  expect(delivery).toMatch(/由你依据用户要求、已批准计划.*判断是否交付/)
  expect(delivery).toContain('delivery_preflight.warnings 供你判断影响')
  expect(delivery).toContain('不能降低用户要求')
  expect(delivery).toContain('不能把失败或未经验证的结果说成通过')
  expect(delivery).toContain('经宿主登记成功后完成')
  expect(MASTER_RESULT_INSTRUCTIONS).toContain('不得批准操作、扩大授权或新建任务')
})

it('keeps progress counters and mandatory review sequences out of user replies without removing optional checks', () => {
  const instructions = [MASTER_DELIVERY_STATUS_INSTRUCTIONS, MASTER_RESULT_INSTRUCTIONS, RESULT_REPORTING_INSTRUCTIONS,
    masterControlInstructions(['replan', 'deliver', 'deliver_with_issues'])].join('\n')
  expect(instructions).not.toMatch(/delivery\.progress|reported\/required|accepted\/required|pending_receipts|pending_incidents|宿主采信/)
  expect(instructions).not.toMatch(/优先 review_evidence|缺证优先补验|先只读查证|按本轮格式简记/)
  expect(masterControlInstructions(['review_evidence'])).toContain('只复核记录，不重跑命令')
  expect(RESULT_REPORTING_INSTRUCTIONS).toContain('不复述内部调度')
})

it('keeps the delivery options and timeout limits in the offered controls', () => {
  expect(MASTER_DELIVERY_STATUS_INSTRUCTIONS).toContain('带已知问题交付')
  expect(masterControlInstructions(['deliver_with_issues'])).toContain('deliver_with_issues：带已知问题交付')
  expect(masterControlInstructions(['deliver'])).not.toContain('deliver_with_issues')
  expect(masterControlInstructions(['dispatch_verification'])).toContain('每轮独立验收最多补验一次')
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
  // This release's host-only rule was never an editable default.
  expect(masterAgentMd({ ...config.agent, agent_md: MASTER_BASE_INSTRUCTIONS })).toBe(MASTER_BASE_INSTRUCTIONS)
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

it.each(['executor', 'planner', '材料核查'])('keeps the selected %s profile during member reachability checks', role => {
  const config = configuration()
  config.prompt_purpose = 'self_check'
  Object.assign(config.agent, { id: 'member', role, agent_md: '手写规则 ' + role,
    skills: [{ id: 's', name: '资料', content: '实测值' }], prompts: [{ id: 'p', name: '顺序', content: '最后' }] })
  const text = agentInstructions(role, config)
  expect(text).toBe([config.agent.agent_md, 'Skill: 资料\n实测值', 'Prompt: 顺序\n最后', COMMUNICATION_INSTRUCTIONS].join('\n\n'))
  expect(text).not.toContain('你是总控')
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
  expect(SINGLE_AGENT_INSTRUCTIONS).toContain('结构化协作动作不受此原生工具限制')
  expect(MASTER_CHAT_INSTRUCTIONS).toContain('request_team')
  expect(SINGLE_AGENT_INSTRUCTIONS).not.toContain('无需开启正式计划')
  expect(SINGLE_AGENT_INSTRUCTIONS).not.toContain('所有工作由当前 Agent 自己完成')
  expect(MASTER_CHAT_INSTRUCTIONS).toContain('规划模式')
  expect(MASTER_CHAT_INSTRUCTIONS).toContain('会议室')
})
