import { z } from 'zod'
import { ClusterError } from './model.ts'
import { resourceKey } from './resource-key.ts'
import { redactText, redactValue } from './redaction.ts'

export const PLAN_CORRECTION_INSTRUCTION = '依据原需求、最新反馈和校验事实修正计划。保留交付目标和必要验收要求，遵守现有权限，禁止调用工具或执行任务。'

/** Business repair may fix the graph and invalid aliases. A valid reservation
 * follows its step ID even if the repair reorders steps or only returns a delta. */
export function preserveReservations(original: unknown, corrected: { id: string; exclusive_resources?: string[] }[]) {
  if (!original || typeof original !== 'object' || !('steps' in original) || !Array.isArray(original.steps)) return
  const remaining = new Map(corrected.map(step => [step.id, [...step.exclusive_resources ?? []]]))
  for (const [index, step] of original.steps.entries()) {
    if (typeof step?.id !== 'string' || !Array.isArray(step.exclusive_resources)) continue
    const keys = remaining.get(step.id.trim()) ?? []
    for (const [i, raw] of step.exclusive_resources.entries()) {
      if (typeof raw !== 'string') continue
      const key = raw.trim().toLowerCase()
      if (key.length > 100 || !resourceKey.test(key)) continue
      const found = keys.indexOf(key)
      if (found < 0) throw new z.ZodError([{ code: 'custom', path: ['steps', index, 'exclusive_resources', i],
        message: '计划纠正删除或替换了原步骤已声明的有效独占资源。' }])
      keys.splice(found, 1)
    }
  }
}

export function rejectedPlan(output: unknown, secrets: string[], meeting = false) {
  return redactValue(output, { secrets, omitKeys: ['blocks', 'reasoning', 'analysis', 'attachments', 'attachment_notes'],
    maxLength: meeting ? 4000 : 16000, maxArrayItems: meeting ? 50 : 100 })
}

export function isPlanCorrectionError(error: unknown): boolean {
  if (error instanceof ClusterError && business.get(error)?.field === 'execution.workspace_inputs') return true
  return error instanceof z.ZodError || error instanceof ClusterError && [
    'execution_required', 'project_directory_mismatch', 'agent_ambiguous', 'agent_unavailable', 'unread_reference',
    'delivery_reuse_invalid', 'handoff_reference_conflict', 'handoff_limit', 'verification_not_independent', 'verification_empty', 'verification_scope',
    'network_policy_unsupported', 'network_scope', 'permission_scope', 'tool_scope',
  ].includes(error.code)
}

type Scope = 'plan' | 'delta'
interface Fact { message: string; stepId?: string; field?: string; scope?: Scope }
const business = new WeakMap<ClusterError, Fact>()
const origins = new WeakMap<z.ZodError, { scope: Scope; ids: (string | undefined)[] }>()
const evidence = Symbol('plan validation facts')

/** Keep private evidence off the HTTP error, user message, persisted diagnostic and model schema. */
export function planError(error: ClusterError, fact: Fact) {
  business.set(error, fact)
  return error
}
export function isDeltaConflict(error: ClusterError) {
  return error.code === 'revision_conflict' && business.get(error)?.scope === 'delta'
}
export function planIssue(facts: Fact[], omitted = 0) {
  return { params: { [evidence]: { facts, omitted } } }
}
function issueEvidence(issue: z.core.$ZodIssue) {
  if (issue.code === 'custom') return (issue.params as ReturnType<typeof planIssue>['params'] | undefined)?.[evidence]
}

/** Collect only positions and unique IDs, including for structural errors before superRefine runs. */
export function parsePlanInput<T extends z.ZodType>(schema: T, input: unknown, scope: Scope): z.output<T> {
  const result = schema.safeParse(input)
  if (result.success) return result.data
  const steps = input && typeof input === 'object' && 'steps' in input ? input.steps : undefined
  const ids = Array.isArray(steps) && steps.length <= 50 ? steps.map(s => typeof s?.id === 'string' ? s.id.trim() : undefined) : []
  origins.set(result.error, { scope, ids: ids.map(id => ids.indexOf(id) === ids.lastIndexOf(id) ? id : undefined) })
  throw result.error
}

function fieldPath(parts: PropertyKey[]) {
  let result = ''
  for (const part of parts) {
    if (typeof part === 'number') result += '[' + part + ']'
    else if (typeof part === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(part)) result += (result ? '.' : '') + part
    else break
  }
  return result
}

// Never forward raw messages for unmarked issues. Zod can interpolate unknown keys and input values.
function structuralFact(issue: z.core.$ZodIssue) {
  switch (issue.code) {
    case 'invalid_type': return '要求的类型为 ' + issue.expected
    case 'unrecognized_keys': return '存在 ' + issue.keys.length + ' 个未定义字段'
    case 'too_small': return '小于下限 ' + issue.minimum
    case 'too_big': return '超过上限 ' + issue.maximum
    case 'invalid_value': return '值不属于允许的选项'
    case 'invalid_format': return '字段格式无效'
    default: return issue.code
  }
}

export function displayIssue(issue: z.core.$ZodIssue) {
  return issue.code === 'unrecognized_keys' ? structuralFact(issue) : issue.message
}

/** One bounded, deduplicated text field for the model. Display-only explanations stay out of this path. */
export function correctionProblem(error: unknown, secrets: string[], limit: 6 | 12 = 12): string {
  const clean = (value: string, maxLength: number) => redactText(value, { secrets, maxLength })
  const safeId = (id?: string) => id && /^[a-zA-Z0-9_-]{1,64}$/.test(id) && clean(id, 64) === id ? id : undefined
  if (error instanceof ClusterError) {
    const fact = business.get(error)
    const code = /^[a-z_]{1,64}$/.test(error.code) ? error.code : 'plan_error'
    if (!fact) return clean(code, 64)
    return clean([code, fact.scope === 'delta' ? '修订差量' : '', safeId(fact.stepId), fact.field, fact.message].filter(Boolean).join(' '), 600)
  }
  if (!(error instanceof z.ZodError)) return 'plan_error'
  const origin = origins.get(error)
  const selected: { group: string; line: string; first: boolean }[] = []
  const fields = new Set<string>()
  const seen = new Set<string>()
  const counted = new Set<NonNullable<ReturnType<typeof issueEvidence>>>()
  let omitted = 0
  for (const issue of error.issues) {
    const stored = issueEvidence(issue)
    const index = issue.path[0] === 'steps' && typeof issue.path[1] === 'number' ? issue.path[1] : undefined
    const path = fieldPath(index === undefined ? issue.path : issue.path.slice(2))
    if (stored?.omitted && !counted.has(stored)) {
      omitted += stored.omitted
      counted.add(stored)
    }
    const facts: Fact[] = stored?.facts ?? [{ message: structuralFact(issue) }]
    for (const fact of facts) {
      const scope = (fact.scope ?? origin?.scope) === 'delta' ? '修订差量' : '完整计划'
      const id = safeId(fact.stepId ?? (index === undefined ? undefined : origin?.ids[index]))
      const group = index === undefined ? scope : scope + '第 ' + (index + 1) + ' 步' + (id ? ' ' + id : '')
      const line = [fact.field ?? path, clean(fact.message, limit === 6 ? 160 : 300)].filter(Boolean).join(' ')
      const key = group + '\n' + line
      if (seen.has(key)) continue
      seen.add(key)
      // Many invalid resources can otherwise use the whole budget before the
      // first dependency or acceptance error. Keep one example per field first.
      const field = (fact.field ?? path).replace(/\[\d+\]/g, '[]')
      const first = !fields.has(field)
      if (selected.length === limit) {
        omitted++
        if (!first || fields.size === limit) continue
        const replace = selected.findLastIndex(item => !item.first)
        selected.splice(replace, 1)
      }
      fields.add(field)
      selected.push({ group, line, first })
    }
  }
  const groups = new Map<string, string[]>()
  for (const { group, line } of selected) {
    const lines = groups.get(group) ?? []
    lines.push(line)
    groups.set(group, lines)
  }
  const text = Array.from(groups, ([group, lines]) => [group, ...lines].join('\n'))
  if (omitted) text.push('另有 ' + omitted + ' 项已省略')
  return text.join('\n') || 'plan_error'
}
