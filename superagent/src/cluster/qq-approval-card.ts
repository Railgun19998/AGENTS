/** Deterministic approval presentation. Frozen domain objects remain authoritative. */
import type { TaskGroupDetail, ExecutionScope } from './model.ts'
import { acceptanceText, independentVerification, writePaths } from './model.ts'
import { executionInputs, executionLocation } from './resource-model.ts'
import { availableWorkers } from './collaboration-limits.ts'
import { roleName } from './configuration-model.ts'
import { permissionLabel } from './workflow-permissions.ts'
import { READ_APPROVAL_METHOD } from './read-approval.ts'
import { VERIFICATION_REPORTS_DIR } from './verification-directory.ts'

export interface QQApprovalCard { title: string; blocks: string[]; summary?: string }
const runtimeName = (value: string) => ({ agent_profiles: '按各 Agent 配置', antigravity_cli: 'Antigravity', codex_app_server: 'Codex', claude_cli: 'Claude', dsh: 'DSH' }[value] ?? value)
const length = (text: string) => Array.from(text).length

function scopeBlocks(scope: ExecutionScope, detail: TaskGroupDetail): string[] {
  const environment = scope.environment
  const location = executionLocation(scope, detail.plan?.steps)
  return [
    ['执行范围', `工作目录：${scope.working_directory}`, `操作权限：${permissionLabel(scope.permission_mode ?? detail.task.permission_mode)}`,
      ...(location ? ['执行位置　' + location] : []),
      ...(scope.workspace_mode === 'isolated' ? ['工作区输入范围\n' + executionInputs(scope)] : []),
      ...(scope.verification_reports ? [`验收报告　宿主按任务和轮次归档至 ${VERIFICATION_REPORTS_DIR}/`] : []),
      `工具权限：${scope.tools.map(tool => ({ native: '原生工具', 'native-read-only': '原生工具 · 只读' }[tool] ?? tool)).join('、') || '未授权工具'}`,
      `计划批准上限：${scope.max_workers}`,
      ...(detail.concurrency ? [`当前可用并发：${availableWorkers(detail.concurrency, scope.max_workers)} 个（仍受依赖和资源占用限制）`] : []), `执行入口：${runtimeName(scope.runtime)}`,
      `执行环境：${!environment || environment.kind === 'local' ? '本机' : environment.kind === 'conda' ? `Conda\n解释器：${environment.executable}\n环境目录：${environment.prefix}` : `容器 ${environment.container_id}\n容器目录：${environment.directory}\n容器入口：${environment.executable}`}`].join('\n'),
    `对外数据范围：${scope.external_data}`,
  ]
}

export function stageApprovalCard(detail: TaskGroupDetail, stage: 'plan' | 'execution', agentName: (id: string) => string | undefined): QQApprovalCard {
  const plan = detail.plan, blocks: string[] = []
  const combined = stage === 'plan' && Boolean(plan?.hash) && detail.envelope?.plan_hash === plan?.hash
  const envelope = stage === 'execution' || combined || !plan?.hash ? detail.envelope : undefined
  const scope = envelope ?? plan?.execution
  const location = scope && executionLocation(scope, plan?.steps)
  if (stage === 'plan' && plan) {
    if (plan.changes) {
      const { changed, removed, downstream, preserved, reason, links, remove_acceptance_ids, actions } = plan.changes
      const existing = new Set(plan.baseline?.map(row => row.step_id))
      const edited = changed.filter(id => !plan.baseline || existing.has(id))
      const verify = (id: string) => independentVerification(plan.steps.find(s => s.id === id))
      const sessions = { new: '新建会话', resume: '必须接续原会话', prefer_resume: '优先接续，安全核查通过后允许新建' }
      blocks.push([`主计划 v${plan.revision} 修订原因　${reason}`, '修改　' + edited.filter(id => !verify(id)).join('、'),
        '新增　' + changed.filter(id => plan.baseline && !existing.has(id)).join('、'), '复验　' + edited.filter(verify).join('、'),
        '取消或替换　' + removed.join('、'), '关联下游　' + downstream.join('、'), '保留　' + preserved.join('、'),
        changed.some(id => plan.baseline && !existing.has(id)) && '每个新增工作项均新建独立会话。',
        ...(actions ?? []).map(a => [a.step_id, a.source_step_id && a.source_step_id !== a.step_id
          ? '旧版跨项接续指令已停用，请重新修订' : a.session && sessions[a.session], a.reason].filter(Boolean).join(' · ')),
        ...links.map(link => link.from.join('、') + ' → ' + (link.to.join('、') || '取消')),
        ...(remove_acceptance_ids?.length ? ['不再必测　' + remove_acceptance_ids.join('、')] : []),
        plan.goal, plan.approach, ...plan.constraints ?? [], ...plan.deliverables ?? []].filter(Boolean).join('\n'))
    }
    const intro = combined
      ? `计划共 ${plan.steps.length} 步。本次将同时确认计划、执行范围与执行者配置，批准后直接开始执行。`
      : `计划共 ${plan.steps.length} 步。确认计划后仍需单独确认执行范围。`
    blocks.push(`${intro}\n${plan.steps.some(step => independentVerification(step)) ? '本轮已安排独立验收。' : '本轮未安排独立验收。'}`)
    const index = (id: string) => { const step = plan.steps.findIndex(step => step.id === id); return step < 0 ? id : `第 ${step + 1} 步` }
    for (const [i, step] of plan.steps.entries()) {
      const binding = envelope?.bindings?.find(binding => binding.step_id === step.id)?.configuration.agent
      blocks.push([`步骤 ${i + 1}：${step.title}`, `执行者：${binding?.name ?? ((step.agent_id && agentName(step.agent_id)) || roleName(step.role))}`,
        `依赖：${step.depends_on.map(index).join('、') || '无'}`, `验收标准：${acceptanceText(step)}`].join('\n'))
      if (step.exclusive_resources?.length) blocks.push('独占资源　' + step.exclusive_resources.join('、'))
      if (plan.changes) blocks.push([`步骤编号　${step.id}`, '写入　' + (step.write_paths ?? step.output_files ?? ['未声明']).join('、'),
        '交付　' + (step.output_files ?? []).join('、'), '复用　' + (step.reuse_artifact_ids ?? []).join('、'),
        '参考　' + (step.reference_artifact_ids ?? []).join('、')].join('\n'))
      for (const reference of step.references ?? []) blocks.push(`步骤 ${i + 1} 的参考要求：${reference.text}`)
    }
  }
  blocks.push('正式成员可在本任务内互相提问。答复仅供参考，验收仍须独立核验。')
  if (scope) blocks.push(...scopeBlocks(scope, detail))
  else if (detail.task.permission_mode) blocks.push(`操作权限：${permissionLabel(detail.task.permission_mode)}`)
  if (scope && location && plan && (stage === 'execution' || !plan.changes)) {
    for (const [i, step] of plan.steps.entries()) {
      const paths = writePaths(step, scope.tools.includes('native-read-only'))
      blocks.push(`步骤 ${i + 1} 写入范围　` + (paths.includes('.') ? '整个项目目录（.）' : paths.join('、') || '无项目写入'))
    }
  }
  if (scope?.network_access === false || detail.task.network_access === false) blocks.push('此任务已限制联网。')
  if (stage === 'execution' || combined) for (const binding of envelope?.bindings ?? []) {
    const { agent, runtime } = binding.configuration
    const step = plan?.steps.find(step => step.id === binding.step_id)
    blocks.push([`执行者：${agent.name}${step ? ` · ${step.title}` : ''}`, `运行时：${runtimeName(agent.runtime)}`,
      `模型：${agent.model || runtime.model || '原生默认模型'}`, `配置版本：${agent.version}`,
      ...(agent.skills?.length ? [`Skill：${agent.skills.map(skill => skill.name).join('、')}`] : [])].join('\n'))
  }
  const brief = (text: string) => Array.from(text).slice(0, 70).join('') + (length(text) > 70 ? '…' : '')
  const summary = stage === 'plan' && plan ? [
    `${combined ? '计划与执行范围概览' : '计划概览'} · 共 ${plan.steps.length} 步`,
    ...(location ? [location] : []),
    plan.steps.some(step => independentVerification(step)) ? '本轮已安排独立验收。' : '本轮未安排独立验收。',
    '正式成员可在本任务内互相提问。',
    ...plan.steps.slice(0, 5).map((step, index) => `${index + 1}. ${brief(step.title)}`),
    ...(plan.steps.length > 5 ? [`其余 ${plan.steps.length - 5} 步见详情。`] : []),
    combined ? '本次将同时确认计划、执行范围与执行者配置；请查看完整验收标准、参考要求、执行范围及执行者配置后决定。'
      : '请查看完整验收标准、参考要求及执行范围后决定。',
  ].join('\n')
    : (location ? location + '\n' : '') + '执行范围包含多项内容，请查看工作目录、操作权限、工具、对外数据和执行者配置后决定。'
  return { title: combined ? '待确认：计划与执行范围' : stage === 'plan' ? '待确认：任务计划' : '待确认：执行范围', blocks, summary }
}

const labels: Record<string, string> = { command: '完整命令', cwd: '工作目录', reason: '申请原因', justification: '申请理由',
  questions: '补充问题', question: '问题', header: '主题', options: '可选答案', label: '选项', description: '说明', id: '问题编号',
  optional: '可选', supplement_for: '补充说明对应的问题编号', multi_select: '多选', allow_custom: '允许自填',
  path: '路径', paths: '路径', changes: '文件变更', diff: '变更内容', grantRoot: '授权目录', permissions: '申请权限',
  additionalPermissions: '附加权限', network: '网络', fileSystem: '文件系统', read: '读取', write: '写入', tool: '工具',
  toolName: '工具', toolInput: '工具参数', input: '输入', arguments: '参数', availableDecisions: '可用决定', proposedExecpolicyAmendment: '建议命令规则' }
function fields(value: unknown, prefix = ''): string[] {
  if (typeof value === 'string' && /完整命令：|变更内容：/.test(prefix)) {
    const fence = '`'.repeat(Math.max(3, ...Array.from(value.matchAll(/`+/g), match => match[0].length + 1)))
    return [`${prefix}\n${fence}\n${value}\n${fence}`]
  }
  if (value === null || typeof value !== 'object') return [`${prefix}${typeof value === 'boolean' ? value ? '是' : '否' : String(value)}`]
  if (Array.isArray(value)) return value.length ? value.flatMap((item, index) => fields(item, `${prefix}${index + 1}. `)) : [`${prefix}无`]
  return Object.entries(value).flatMap(([key, item]) => fields(item, `${prefix}${labels[key] ?? key}：`))
}
export function toolApprovalCard(method: string, params: Record<string, unknown>, actor: string, reply?: string): QQApprovalCard {
  // Network access is a runtime setting. Keep the original request and actual tool arguments intact.
  const display = { ...params }
  for (const key of ['permissions', 'additionalPermissions']) {
    const value = display[key]
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'network')) continue
    const { network, ...other } = value as Record<string, unknown>
    if (Object.keys(other).length) display[key] = other
    else delete display[key]
  }
  const entries = Object.entries(display).filter(([key]) => !['threadId', 'turnId', 'itemId', 'approvalId', 'thread_id', 'turn_id'].includes(key))
  const brief = (value: unknown, max = 160) => typeof value === 'string' ? Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, max).join('') + (length(value) > max ? '…' : '') : ''
  const operation = method === READ_APPROVAL_METHOD ? '单次读取文件' : method === 'item/commandExecution/requestApproval' ? '执行命令' : method === 'item/fileChange/requestApproval' ? '修改文件' : method === 'item/tool/requestUserInput' ? '补充回答' : '调用工具'
  const changes = params.changes && typeof params.changes === 'object' && !Array.isArray(params.changes) ? Object.keys(params.changes) : []
  const paths = [...new Set([params.path, ...(Array.isArray(params.paths) ? params.paths : []), ...changes].filter((item): item is string => typeof item === 'string'))]
  const permissions = display.additionalPermissions ?? display.permissions
  const summary = ['审批事项概览', `执行者：${brief(actor, 60)}；申请${operation}。`,
    ...(params.command ? [`命令预览：${brief(params.command, 160)}`] : []),
    ...(params.toolName ?? params.tool ? [`工具：${brief(params.toolName ?? params.tool, 60)}`] : []),
    ...(params.cwd ? [`工作目录：${brief(params.cwd, 100)}`] : []),
    ...(params.justification ?? params.reason ? [`申请原因：${brief(params.justification ?? params.reason, 120)}`] : []),
    ...(paths.length ? [`涉及文件：${paths.slice(0, 3).map(path => brief(path, 60)).join('、')}${paths.length > 3 ? `等 ${paths.length} 项` : ''}`] : []),
    ...(permissions ? [`申请权限：${brief(fields(permissions).join('；'), 120)}`] : []),
  ].join('\n')
  return { title: method === READ_APPROVAL_METHOD ? '文件读取需要确认' : method === 'item/tool/requestUserInput' ? '需要你的补充' : method === 'item/commandExecution/requestApproval' ? '待确认：命令执行' : method === 'item/fileChange/requestApproval' ? '待确认：文件修改' : '待确认：工具操作',
    summary: summary + '\n完整操作内容与权限见详情，请完整阅读后决定。',
    blocks: [summary, `执行者：${actor}`, ...(['item/tool/requestUserInput', 'item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method) ? [] : [`请求类型：${method}`]),
      ...(reply ? [reply] : []), ...entries.flatMap(([key, value]) => fields(value, `${labels[key] ?? key}：`))] }
}

export function approvalPages(card: QQApprovalCard): { pages: string[]; reviewable: boolean } {
  const pages: string[] = []; let current = ''
  for (const block of card.blocks) {
    // Split only at explicit field/line boundaries. An oversized line requires web review, never truncation.
    const units = length(block) <= 1200 || block.includes('```') ? [block] : block.split('\n')
    if (units.some(unit => length(unit) > 1200)) return { pages: ['必要内容过长，无法在 QQ 单页完整展示。请在网页完整审阅；QQ 仍可拒绝此请求。'], reviewable: false }
    for (const unit of units) {
      if (current && length(current + '\n\n' + unit) > 1200) { pages.push(current); current = '' }
      current = current ? current + '\n\n' + unit : unit
    }
  }
  if (current) pages.push(current)
  return { pages: pages.length > 1 && card.summary ? [card.summary, ...pages] : pages.length ? pages : ['请在网页审阅此请求。'], reviewable: pages.length > 0 }
}
