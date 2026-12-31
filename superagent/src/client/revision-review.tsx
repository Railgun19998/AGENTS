import { useMemo, useState, type ReactNode } from 'react'
import { roleName } from '../cluster/configuration-model.ts'
import { DIRECT_LOCATION, executionInputs, executionLocation } from '../cluster/resource-model.ts'
import { acceptanceText, writePaths, type AcceptanceItem, type ExecutionEnvelope, type ExecutionScope,
  type HistoryReference, type PlanRevision, type ProjectEnvironment } from '../cluster/model.ts'
import { permissionLabel } from '../cluster/workflow-permissions.ts'
import { bindingText, comparePlans, type FieldChange, type ItemChange } from './plan-comparison.ts'
import { PlanText, StepAcceptance, StepFiles, StepHeading, StepMeta } from './plan-step-details.tsx'
import { projectEnvironmentLabel } from './project-environment.tsx'


function stepName(plan: PlanRevision, id: string) {
  const index = plan.steps.findIndex(step => step.id === id)
  return index < 0 ? id : '#' + (index + 1) + ' ' + plan.steps[index]!.title
}

function valueText(key: string, value: unknown, plan: PlanRevision): string {
  if (key === 'workspace_mode') return value === 'isolated' ? '独立工作区' : '项目原目录'
  if (key === 'workspace_git_native') return value ? 'Git 原生检出与合并' : '不使用原生检出与合并'
  if (key === 'workspace_inputs' && value == null) return '未单独声明输入'
  if (key === 'workspace_access' && value === 'direct') return DIRECT_LOCATION
  if (key === 'workspace_access') return value === 'worktree' ? 'Git Worktree 独立工作树，宿主管理 Git 与写回' :
    value === 'copy' ? '历史隔离文件副本，授权已失效' : '按原授权范围'
  if (value == null) return '未设定'
  // A binding can contain private agent instructions. Never serialize the whole configuration.
  if (key === 'binding') return bindingText(value)
  if (Array.isArray(value)) return value.map(entry => valueText(key, entry, plan)).join('\n') || '无'
  if (typeof value === 'boolean') return value ? '允许' : '不允许'
  if (key === 'acceptance_items') return acceptanceText({ acceptance: '', acceptance_items: [value as AcceptanceItem] }).trim()
  if (key === 'input_files') {
    const file = value as { path: string; from_step: string }
    return file.path + '（来自 ' + file.from_step + '）'
  }
  if (key === 'references') {
    const ref = value as HistoryReference
    return ref.source_task_id + ' · #' + ref.source_ids.join('、') + ' · ' + ref.text
  }
  if (key === 'environment') {
    const env = value as ProjectEnvironment
    return [projectEnvironmentLabel(env), env.kind !== 'local' && env.executable, env.kind === 'docker' && env.container_id].filter(Boolean).join('\n')
  }
  if (key === 'permission_mode') return permissionLabel(value as ExecutionScope['permission_mode'])
  if (key === 'depends_on' || key === 'release_after_verification') return stepName(plan, String(value)) + '（' + value + '）'
  if (key === 'role') return roleName(String(value)) + '（' + value + '）'
  if (key === 'write_paths' && value === '.') return '整个项目目录（.）'
  if (key === 'runtime' && value === 'agent_profiles') return '按各 Agent 配置'
  return String(value)
}

type Versions = { plan: PlanRevision; prior: PlanRevision }

function FieldTable({ fields, plan, prior, label }: Versions & { fields: FieldChange[]; label: string }) {
  return <table className="fc-revision-table" aria-label={label}>
    <thead><tr><th scope="col">字段</th><th scope="col">v{prior.revision} 原计划</th><th scope="col">v{plan.revision} 修订版</th></tr></thead>
    <tbody>{fields.map(field => <tr key={field.key} data-field={field.key}>
      <th scope="row">{field.label}</th>
      <td data-version={'v' + prior.revision}>{valueText(field.key, field.before, prior)}</td>
      <td data-version={'v' + plan.revision}>{valueText(field.key, field.after, plan)}</td>
    </tr>)}</tbody>
  </table>
}

function FieldDetails({ fields, plan, prior, label, id }: Versions & { fields: FieldChange[]; label: string; id?: string }) {
  if (!fields.length) return null
  return <details className="fc-revision-fields">
    <summary><strong>{label} {fields.length} 项</strong><span>{fields.map(f => f.label).join('、')}</span></summary>
    {id && <code>{id}</code>}
    <FieldTable fields={fields} plan={plan} prior={prior} label={label} />
  </details>
}

type Snapshots = Versions & { envelope?: ExecutionEnvelope; previous?: ExecutionEnvelope }
const sessions = { new: '新建会话', resume: '必须接续原会话', prefer_resume: '优先接续，安全核查通过后允许新建' }

function RevisionCard({ item, plan, prior, envelope, previous, change }: Snapshots & { item: ItemChange; change?: PlanRevision['changes'] }) {
  const { id, kind, fields, action } = item
  const step = item.step ?? item.old!
  const version = item.step ? plan : prior
  const snapshot = item.step ? envelope : previous
  const index = version.steps.findIndex(s => s.id === id) + 1
  const dependencies = step.depends_on.map(dep => {
    const pos = version.steps.findIndex(s => s.id === dep)
    return pos < 0 ? dep : '#' + (pos + 1)
  })
  const member = snapshot?.bindings?.find(b => b.step_id === id)?.configuration.agent
  const invalid = action?.source_step_id && action.source_step_id !== id
  const session = invalid ? '旧版跨项接续指令已停用，请重新修订'
    : kind === '新增' && change ? '新建独立会话' : action?.session && sessions[action.session]
  const writes = writePaths(step, (snapshot ?? version.execution)?.tools.includes('native-read-only'))
  return <li data-revision-step={id} data-work-color={(index - 1) % 6}>
    <div className="fc-plan-modal-step-head">
      <StepHeading index={index} phase={step.phase} title={step.title}>
        <span className="fc-revision-tags">
          <span data-kind={kind}>{kind}</span>
          {session && <span className={invalid ? 'fc-revision-warning' : undefined}>{session}</span>}
        </span>
      </StepHeading>
    </div>
    <StepMeta assignee={member?.name ?? step.agent_id} role={roleName(step.role)} dependencies={dependencies}>
      {!item.step && <span>原计划 v{prior.revision}</span>}
      {change?.downstream?.includes(id) && <span>关联下游</span>}
    </StepMeta>
    {action?.reason && <PlanText text={action.reason} label="工作项理由" />}
    {kind === '新增' && <>
      <StepAcceptance text={acceptanceText(step)} />
      <StepFiles inputFiles={step.input_files} outputFiles={step.output_files} writePaths={writes} />
      {!writes.length && !step.input_files?.length && !step.output_files?.length && <span>无项目写入</span>}
    </>}
    <FieldDetails fields={fields} plan={plan} prior={prior} label="字段变更" id={id} />
  </li>
}

function writeSet(plan: PlanRevision, envelope?: ExecutionEnvelope) {
  const readOnly = (envelope ?? plan.execution)?.tools.includes('native-read-only')
  return new Set(plan.steps.flatMap(step => writePaths(step, readOnly)))
}

function writeSummary(paths: Set<string>) {
  return paths.has('.') ? '整个项目可写' : paths.size ? paths.size + ' 处可写' : '无项目写入'
}

/** Keep short permission changes visible even when a plan carries hundreds of paths. */
function ScopeChanges({ fields, plan, prior }: Versions & { fields: FieldChange[] }) {
  if (!fields.length) return null
  const label = ({ key, label, before, after }: FieldChange) => {
    if (key === 'write_paths') {
      const a = writeSummary(new Set(before as string[])), b = writeSummary(new Set(after as string[]))
      return a === b ? '写入路径已变化' : a + ' → ' + b
    }
    if (key === 'tools' || key === 'permission_mode' || key === 'max_workers') {
      const old = valueText(key, before, prior), next = valueText(key, after, plan)
      return label + ' ' + old + ' → ' + next
    }
    return label + '已变化'
  }
  return <details className="fc-revision-scope-changes">
    <summary><strong>执行范围变更 {fields.length} 项</strong> {fields.map(label).join(' · ')}</summary>
    <FieldTable fields={fields} prior={prior} plan={plan} label="执行范围变更" />
  </details>
}

export function RevisionReview({ plan, prior, envelope, previous, permissionMode, scopeDetails }: Snapshots & {
  permissionMode?: ExecutionScope['permission_mode']; scopeDetails: ReactNode
}) {
  const { business, scope, items, change } = useMemo(() =>
    comparePlans(plan, prior, envelope, previous), [plan, prior, envelope, previous])
  const current = envelope ?? plan.execution
  const original = previous ?? prior.execution
  const location = current && executionLocation(current, plan.steps)
  const before = writeSet(prior, previous), after = writeSet(plan, envelope)
  const writeChange = before.size !== after.size || [...after].some(path => !before.has(path))
  const ranges = scope.filter(field => field.key !== 'network_access').map(field => field.key === 'workspace_inputs' ? {
    ...field, before: original?.workspace_mode && executionInputs(original), after: current?.workspace_mode && executionInputs(current),
  } : field)
  if (writeChange) ranges.push({ key: 'write_paths', label: '有效写入范围', before: [...before], after: [...after] })
  const network = scope.find(field => field.key === 'network_access')
  const groups: ItemChange['kind'][] = change ? ['修改', '新增', '复验', '保留', '取消'] : ['调整', '新增', '取消', '未变']
  for (const { kind } of items) if (!groups.includes(kind)) groups.push(kind)
  const [selected, setSelected] = useState<ItemChange['kind']>()
  const active = selected ?? groups.find(kind => items.some(item => item.kind === kind))
  const removals = change?.remove_acceptance_ids
  return <section className="fc-revision-changes" aria-label="版本变更">
    <div className="fc-revision-intro">
      <strong>与 v{prior.revision} 相比{change && ' · 修订原因'}</strong>
      {change && <PlanText text={change.reason} label="修订原因" />}
      {plan.workspace_choice && plan.workspace_feedback && <>
        <strong>冲突处理意见 · 依据 {plan.workspace_choice.slice(0, 12)}</strong>
        {plan.workspace_paths?.length && <p>{plan.workspace_paths.join('、')}</p>}
        <PlanText text={plan.workspace_feedback} label="冲突处理意见" />
      </>}
      <FieldDetails fields={business} prior={prior} plan={plan} label="计划内容变更" />
    </div>
    {!!removals?.length && <div className="fc-revision-warning"><strong>移除或降为可后补的必要验收条件</strong> · {removals.join('、')}</div>}
    {current && <details className="fc-revision-scope">
      <summary><strong>执行范围</strong>
        <span>{permissionLabel(current.permission_mode ?? permissionMode)} · {writeSummary(after)} · 计划批准上限 {current.max_workers}</span>
        {location && <span>{location}</span>}
      </summary>
      {scopeDetails}
    </details>}
    {network && <FieldTable fields={[{ ...network, label: network.after ? '新版本恢复默认联网' : '新版本限制联网' }]}
      prior={prior} plan={plan} label="工具联网变更" />}
    <ScopeChanges fields={ranges} plan={plan} prior={prior} />
    {!!change?.links?.length && <div className="fc-revision-links">{change.links.map((link, index) =>
      <div key={index}><strong>{!link.to.length ? '取消' : link.from.length > 1 ? '合并' : link.to.length > 1 ? '拆分' : '替换'}</strong>
        {' · ' + link.from.map(id => stepName(prior, id)).join('、')}{!!link.to.length && ' → ' + link.to.map(id => stepName(plan, id)).join('、')}</div>)}
    </div>}
    {!!change?.downstream?.length && <details><summary>关联下游 · {change.downstream.length} 项</summary>
      {change.downstream.map(id => <div key={id}>{stepName(plan, id)}</div>)}</details>}
    <div role="group" aria-label="修订工作项" className="fc-revision-groups">
      {groups.map(kind => {
        const count = items.filter(item => item.kind === kind).length
        return <button key={kind} type="button" aria-pressed={active === kind} disabled={!count} onClick={() => setSelected(kind)}>
          {kind}<span>{count}</span>
        </button>
      })}
    </div>
    <ol className="fc-plan-modal-steps fc-revision-list" aria-label={active + '工作项'}>
      {items.filter(item => item.kind === active).map(item => <RevisionCard key={item.id} item={item} plan={plan} prior={prior}
        envelope={envelope} previous={previous} change={change} />)}
    </ol>
  </section>
}
