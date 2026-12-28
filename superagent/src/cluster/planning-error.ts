import { z } from 'zod'
import type { RuntimeId } from './model.ts'
import { redactText } from './redaction.ts'
import { displayIssue } from './plan-correction.ts'
import { planningReadFailure, type ReadReason } from './planning-read-error.ts'

/** Persist only bounded, redacted error metadata, never provider responses or tool output. */
export interface PlanningDiagnostic {
  phase: 'prepare' | 'runtime' | 'output' | 'save'
  runtime?: RuntimeId
  name: string
  message: string
  code?: string
  causes: { name: string; message: string; code?: string }[]
  issues?: { path: string; code: string; message: string }[]
  /** Present only for grouped errors. Older events contain at most 12 details and no reliable total. */
  issue_count?: number
  initial_failure?: string
  read_reason?: ReadReason
}
const PHASES = { prepare: '总控准备失败', runtime: '总控运行时调用失败', output: '总控结果处理失败', save: '总控结果保存失败' }
const MAX_DETAILS = 12
function category(issue: z.core.$ZodIssue) {
  const field = issue.path[0] === 'steps' ? issue.path[2] : issue.path[0]
  if (field === 'exclusive_resources') return '独占资源格式错误'
  if (field === 'acceptance_items' && issue.message === '只有独立验收步骤可声明验收场景') return '非独立验收步骤声明验收场景'
  if (field === 'acceptance_items') return '验收场景声明错误'
  if (field === 'depends_on') return '步骤依赖错误'
  if (field === 'write_paths') return '写入范围声明错误'
  if (field === 'output_files') return '交付文件声明错误'
  if (field === 'input_files') return '输入文件声明错误'
  if (field === 'agent_id' || field === 'role') return '成员或角色错误'
  if (field === 'execution') return '执行配置错误'
  return '其他字段校验错误'
}

/** Count all issues locally before sampling. One large array must not hide a later failure category. */
function groupIssues(issues: z.core.$ZodIssue[], clean: (text: string, limit: number) => string) {
  const groups = new Map<string, { count: number; examples: z.core.$ZodIssue[] }>()
  const crowded = issues.length > MAX_DETAILS
  for (const issue of issues) {
    const label = category(issue)
    const group = groups.get(label) ?? { count: 0, examples: [] }
    group.count++
    if (group.examples.length < MAX_DETAILS) group.examples.push(issue)
    groups.set(label, group)
  }
  const lines: string[] = []
  for (const [label, group] of groups) {
    if (crowded) { lines.push(`${label} ${group.count} 项`); continue }
    // Keep short, distinct explanations inline, even when two rules apply to the same field.
    const messages = new Map<string, number>()
    for (const issue of group.examples) {
      const message = clean(displayIssue(issue), 300)
      messages.set(message, (messages.get(message) ?? 0) + 1)
    }
    for (const [message, count] of messages)
      lines.push(count === 1 ? message : `${messages.size === 1 ? label : message} ${count} 项`)
  }
  if (!crowded && lines.length === issues.length) return { examples: issues }
  const examples: z.core.$ZodIssue[] = crowded ? [] : issues
  for (let i = 0; crowded && i < MAX_DETAILS && examples.length < MAX_DETAILS; i++) {
    for (const group of groups.values()) {
      const issue = group.examples[i]
      if (issue) examples.push(issue)
      if (examples.length === MAX_DETAILS) break
    }
  }
  const summary = [`共 ${issues.length} 项问题`, ...lines].join('\n')
  return { examples, summary }
}

export function planningError(error: unknown, phase: PlanningDiagnostic['phase'], runtime?: RuntimeId, secrets: string[] = [],
  firstDiagnostic?: PlanningDiagnostic) {
  const clean = (text: string, limit = 1600) => redactText(text, { secrets, maxLength: limit })
  const describe = (value: unknown) => {
    // Aggregate Zod messages can include rejected values, even in a nested cause.
    if (value instanceof z.ZodError) return { name: 'ZodError', message: '返回结果未通过结构或依赖校验。' }
    const row = value && typeof value === 'object' ? value as { name?: unknown; message?: unknown; code?: unknown } : undefined
    return { name: clean(typeof row?.name === 'string' ? row.name : 'Error', 120),
      message: clean(typeof row?.message === 'string' ? row.message : typeof value === 'string' ? value : '异常未提供可读原因'),
      ...(typeof row?.code === 'string' || typeof row?.code === 'number' ? { code: clean(String(row.code), 120) } : {}) }
  }
  const diagnostic: PlanningDiagnostic = { phase, runtime, ...describe(error), causes: [] }
  const deniedRead = error instanceof Error && planningReadFailure.get(error)
  if (deniedRead) {
    diagnostic.read_reason = deniedRead.reason
    // The owner's task may show a verified locator. The event carries only
    // the classification and summary, even when the source was safe to name.
    const location = deniedRead.location && clean(deniedRead.location, 200) === deniedRead.location ? deniedRead.location : ''
    return { reason: diagnostic.message + (location ? '\n' + location : ''), diagnostic }
  }
  if (firstDiagnostic) {
    const first = firstDiagnostic.issues?.[0]
    const count = firstDiagnostic.issues?.length ?? 0
    diagnostic.initial_failure = clean(first && !firstDiagnostic.issue_count
      ? (count > 1 ? `共 ${count} 项，首项为` : '') + (first.path || '结果') + ' ' + first.message
      : firstDiagnostic.message.replaceAll('\n', '，'), 320)
  }
  const seen = new Set<unknown>([error])
  let cause = error instanceof Error ? error.cause : undefined
  while (cause && !seen.has(cause) && diagnostic.causes.length < 4) {
    seen.add(cause); diagnostic.causes.push(describe(cause))
    cause = cause instanceof Error ? cause.cause : undefined
  }
  if (error instanceof z.ZodError) {
    const { examples, summary } = groupIssues(error.issues, clean)
    diagnostic.issues = examples.map(issue => ({ path: clean(issue.path.map(String).join('.'), 200),
      code: issue.code, message: clean(displayIssue(issue), 300) }))
    if (summary) {
      diagnostic.message = summary
      diagnostic.issue_count = error.issues.length
    }
  }
  const safeNative = !diagnostic.issues && error instanceof Error && /^(Codex|AGY|模型 API|找不到 Codex|总控请求|规划会话|上次总控|所选运行时)/.test(error.message)
  const reason = diagnostic.issues
    ? '总控返回的结果格式或依赖无效，未保存计划、未授予执行权限。' + (diagnostic.issue_count
      ? '\n' + diagnostic.message + '。' : diagnostic.issues.map(issue => `${issue.path || '结果'}: ${issue.message}`).join('；'))
    : safeNative ? diagnostic.message : `${PHASES[phase]}：${diagnostic.message}`
  return { reason: reason + diagnostic.causes.map(cause => `；原因：${cause.code ? cause.code + ' ' : ''}${cause.message}`).join(''), diagnostic }
}
