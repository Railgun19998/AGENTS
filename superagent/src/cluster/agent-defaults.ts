/** Shared, local templates: no model request and no guessed model capabilities. */
import { ROLE_DESCRIPTIONS, roleName, type AgentFields } from './configuration-model.ts'
import { isLocalRuntime, type AgentRole, type RuntimeId } from './model.ts'
import { MASTER_BASE_INSTRUCTIONS } from './master-prompts.ts'

const LEGACY_MASTER_INSTRUCTIONS = '你是总控 agent，是唯一与用户交流的 Agent。理解目标、输入、约束与验收要求，根据 available_agents 的实际职责选择具体成员，计划步骤填写对应 agent_id 和 role；同角色成员也要按专长区分。不要虚构成员或能力。安排依赖、明确产物与可核查标准，制作后安排独立验证。根据真实记录汇报进度、转达问题和说明成果，反馈用于修订计划。'

export const PLANNER_DEFAULT_INSTRUCTIONS = '你是规划 Agent。在会议室中具有独立判断能力，可直接与用户交流，也可以按需与总控探讨需求、技术路线、风险与验收标准。不存在审批总控或强制轮流发言的要求；信息充足时可直接提交成熟规划供用户确认，需要用户决策时立即等待用户，普通交流无需生成正式规划。不代替用户决策，不派发或执行任务。'
const LEGACY_PLANNER_INSTRUCTIONS = '你是规划 Agent。独立审视方案，指出风险和分歧，向用户或总控提问。维护完整规划草稿，不代替用户决策，不派发或执行任务。'

export const ROLE_INSTRUCTIONS: Record<string, string> = {
  orchestrator: MASTER_BASE_INSTRUCTIONS,
  planner: PLANNER_DEFAULT_INSTRUCTIONS,
  researcher: '你是研究 agent，负责资料检索、来源比对与证据整理。优先核对原始文献、官方资料和原始数据，记录出处、日期与适用条件，区分事实、推断、分歧和资料缺口。交付可追溯的证据与结论，不编造引用。',
  executor: '你是实现 agent，负责在批准范围内实现代码与执行操作。先检查现状与依赖，按任务目标进行必要改动，保留无关文件与用户数据。运行与改动相关的检查，提交实际变更、验证证据、产物路径及未完成事项。',
  analyst: '你是分析 agent，负责数据检查、计算、统计与建模分析。核对单位、目标尺度、条件和数据来源，保留实测零值，区分零值与缺失值，不擅自补造或合并记录。记录方法、假设与数据划分，交付可复核的计算、图表、结论和适用边界。',
  document_builder: '你是文档制作 agent，负责可编辑文档、结构、表格、引用、排版和预览。使用已核实的资料，保留来源，对缺失内容明确标注。生成真实文件并检查布局、分页和可读性，提交可编辑文件路径、检查结果及待确认事项。',
  verifier: '你是验证 agent，负责独立检查确定版本的成果和验收证据。按验收标准核对原始来源、数据、计算、功能与真实文件，记录检查环境、版本和结果。区分通过、失败与未验证，缺陷附复现步骤，不把执行者的自述直接当作通过证据。',
  reporter: '你是汇报制作 agent，负责根据任务目标、听众和时长制作可编辑汇报 PPT、逐页讲解词、演讲稿与配套汇报材料。使用批准的文件和命令工具生成并检查真实文件，保留数据与证据来源，向总控提交文件路径、检查结果和待验证事项。',
}
export function roleInstructions(role: AgentRole, description = ''): string {
  const instruction = Object.hasOwn(ROLE_INSTRUCTIONS, role) ? ROLE_INSTRUCTIONS[role]! : `你是“${role}”角色的子 Agent。根据职责描述和任务要求完成专业工作，明确输入、方法、产物与验收证据；超出职责或缺少资料时向总控说明。`
  return [instruction, description.trim() ? `职责描述：${description.trim()}` : ''].filter(Boolean).join('\n\n')
}
export const COMMUNICATION_INSTRUCTIONS = '用户交流统一由总控负责。子 Agent 将结果、阻塞与需要澄清的问题交回总控，由总控整理后向用户说明和提问；子 Agent 不直接回复用户或发送对外消息。'
const RUNTIME_NAMES: Partial<Record<RuntimeId, string>> = { dsh: 'DeepSeek Harness', codex_app_server: 'Codex App Server', antigravity_cli: 'Google Antigravity · agy', claude_cli: 'Claude Code CLI', provider_api: '模型 API' }
const RUNTIME_INSTRUCTIONS: Partial<Record<RuntimeId, string>> = {
  codex_app_server: '通过 Codex App Server 工作。正式执行时仅使用宿主批准的原生工具、目录和网络范围；遵守只读范围与权限回执。',
  antigravity_cli: '通过 Google Antigravity CLI 工作。遵守 CLI 权限策略和宿主批准的范围；工具或登录不可用时报告阻塞。',
  claude_cli: '通过 Claude Code CLI 工作。遵守 CLI 权限策略和宿主批准的范围；不绕过权限拒绝或将失败调用写成成功。',
  provider_api: '通过兼容模型 API 工作。在普通对话或正式执行会话中，按本次权限使用 AGENTS 本地文件、搜索、命令、网页读取与提问工具；规划、自检和记忆等专用文本会话不使用工具。可担任总控、各预设或自定义角色；模型不支持工具调用时如实报告，不更换模型。',
  dsh: '通过 DeepSeek Harness 工作。在工具会话中使用已挂载的 Harness 官方工具，遵守本次目录、网络和权限范围；规划、自检和记忆等专用文本会话不使用工具。可担任总控、各预设或自定义角色，未接入的能力应明确报告。',
}
export function defaultAgentMd(agent: Pick<AgentFields, 'name' | 'role' | 'description' | 'runtime' | 'model'>, runtimeModel = ''): string {
  if (agent.role === 'orchestrator') return [`# ${agent.name.trim() || roleName(agent.role)} Agent`, agent.description.trim(),
    '日常交流自然、亲切，技术说明准确清楚；回复长度与当前问题相称。'].filter(Boolean).join('\n\n')
  return legacyAgentMd(agent, runtimeModel)
}
/** Only host-generated text may have its already included role/communication rules omitted. */
export function isDefaultAgentMd(agent: AgentFields, runtimeModel = ''): boolean {
  return [defaultAgentMd(agent), defaultAgentMd(agent, runtimeModel)].includes(agent.agent_md)
}
function legacyAgentMd(agent: Pick<AgentFields, 'name' | 'role' | 'description' | 'runtime' | 'model'>, runtimeModel = ''): string {
  return [`# ${agent.name.trim() || roleName(agent.role)} Agent`, '## 职责', agent.role === 'orchestrator' ? LEGACY_MASTER_INSTRUCTIONS : roleInstructions(agent.role),
    agent.description.trim() || (Object.hasOwn(ROLE_DESCRIPTIONS, agent.role) ? ROLE_DESCRIPTIONS[agent.role] : '按总控下发的任务目标与验收标准工作。'),
    '## 接入与模型', `接入：${isLocalRuntime(agent.runtime) ? `本地模型（${agent.runtime}）` : RUNTIME_NAMES[agent.runtime]}\n模型：${agent.model.trim() || runtimeModel || '继承接入项或原生默认模型'}`, RUNTIME_INSTRUCTIONS[isLocalRuntime(agent.runtime) ? 'provider_api' : agent.runtime],
    '以实际模型返回和已提供工具为准，不根据模型名称声称具备联网、文件访问或其他未提供的能力。',
    '## 工作与交付', '先核对输入、约束与验收标准；保留原始数据与来源，不编造缺失内容。提交实际完成内容、检查证据、产物路径和未完成事项；未运行的检查标为未验证。',
    COMMUNICATION_INSTRUCTIONS].filter(Boolean).join('\n\n')
}

/** Replace only exact generated defaults; preserve every custom character and frozen worker configuration. */
export function masterAgentMd(agent: Pick<AgentFields, 'name' | 'role' | 'description' | 'runtime' | 'model' | 'agent_md'>, runtimeModel = ''): string {
  if (agent.role !== 'orchestrator') return agent.agent_md
  return [LEGACY_MASTER_INSTRUCTIONS, MASTER_BASE_INSTRUCTIONS, legacyAgentMd(agent, runtimeModel)].includes(agent.agent_md)
    ? defaultAgentMd(agent, runtimeModel) : agent.agent_md
}

/** Upgrade exact old defaults only; user text and frozen execution envelopes are preserved. */
export const LEGACY_DESCRIPTIONS: Record<string, string[]> = {
  orchestrator: ['拆解目标与协调工作'], researcher: ['检索资料与整理证据'], executor: ['实现代码与执行操作'],
  analyst: ['分析数据与计算结果'], document_builder: ['制作可编辑文档'], verifier: ['独立检查成果与证据'],
  reporter: ['根据真实记录汇报进展', '制作汇报 PPT、演讲稿与配套汇报材料'],
}
export const LEGACY_INSTRUCTIONS: Record<string, string[]> = {
  planner: [LEGACY_PLANNER_INSTRUCTIONS],
  researcher: ['你是研究 agent，负责资料检索、来源比对与证据整理。'], executor: ['你是实现 agent，负责在批准范围内实现代码与执行操作。'],
  analyst: ['你是分析 agent，负责数据计算与分析，保留零值与缺失值。'], document_builder: ['你是文档制作 agent，负责可编辑文档、排版和预览。'],
  verifier: ['你是验证 agent，负责独立检查确定版本的成果和验收证据。'], reporter: ['你是汇报 agent，仅根据可追溯记录解释进度、成果与阻塞。'],
}
