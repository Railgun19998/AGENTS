/** Interaction data shared by native requests and the controller. Never a tool approval. */
import { z } from 'zod'

export const UserQuestionSchema = z.object({
  id: z.string().min(1).max(256).refine(id => id.trim() === id && !Object.hasOwn(Object.prototype, id)),
  question: z.string().min(1).max(4000).refine(s => !!s.trim()),
  optional: z.boolean().optional(), supplement_for: z.string().min(1).max(256).optional(),
  options: z.array(z.object({ label: z.string().min(1).max(4000), description: z.string().max(4000).optional() })).max(64).nullish(),
  multi_select: z.boolean().optional(), allow_custom: z.boolean().optional(), isOther: z.boolean().optional(),
  limits: z.object({ type: z.enum(['array', 'string', 'integer', 'number']),
    min: z.number().optional(), max: z.number().optional() }).optional(),
})
export const UserQuestionsSchema = z.array(UserQuestionSchema).min(1).max(32)
  .refine(items => new Set(items.map(i => i.id)).size === items.length)
export type UserQuestion = z.infer<typeof UserQuestionSchema>
export type AskUser = (questions: UserQuestion[]) => Promise<{ answers: Record<string, string[]> }>

/** Apply the same limits before submitting a draft and before settling a pending request. */
export function answerError(q: UserQuestion, values: string[]) {
  if (q.optional && values?.length === 0) return
  if (!values?.length || values.some(v => !v.trim())) return '请填写答案。'
  if (values.length > 64) return '每题最多可提交 64 项，请减少选项或清空自填内容。'
  if (values.some(v => v.length > 4000)) return '单项回答不能超过 4000 字。'
  if (new Set(values).size !== values.length || (!q.multi_select && values.length > 1)) return '请核对所选的答案。'
  if (q.options?.length && (q.allow_custom === false || q.isOther === false) &&
      values.some(v => !q.options!.some(o => o.label === v))) return '请从列出的选项中选择。'
  if (!q.limits) return
  const { type, min, max } = q.limits
  const value = values[0]!
  const n = type === 'array' ? values.length : type === 'string' ? [...value].length : Number(value)
  if (type === 'integer' || type === 'number') {
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?$/.test(value) || !Number.isFinite(n)) return '请输入有效数字。'
    if (type === 'integer' && !Number.isSafeInteger(n)) return '请输入有效整数。'
  }
  if (min != null && n < min) return type === 'array' ? `请至少选择 ${min} 项。` : type === 'string' ? `请至少填写 ${min} 字。` : `请输入不小于 ${min} 的数。`
  if (max != null && n > max) return type === 'array' ? `最多选择 ${max} 项。` : type === 'string' ? `最多填写 ${max} 字。` : `请输入不大于 ${max} 的数。`
}

/** Keep an explicit empty list for a skipped field. An empty answer map means cancellation on the native bridge. */
export function checkedAnswers(originals: unknown, answers: Record<string, string[]>) {
  const batch = UserQuestionsSchema.safeParse(originals)
  if (!batch.success || Object.keys(answers).some(id => !batch.data.some(q => q.id === id))) return
  const result: Record<string, string[]> = {}
  for (const q of batch.data) {
    const values = Object.hasOwn(answers, q.id) ? answers[q.id] : []
    if (!Array.isArray(values) || values.some(v => typeof v !== 'string') || answerError(q, values)) return
    result[q.id] = values
  }
  return result
}
export function validAnswers(originals: unknown, answers: Record<string, string[]>) {
  return !!checkedAnswers(originals, answers)
}

/** App Server wraps each answer, chat sessions use the flat representation. */
export function answerValues(reply: unknown, id: string): string[] {
  if (!reply || typeof reply !== 'object' || !('answers' in reply)) return []
  const answers = reply.answers
  if (!answers || typeof answers !== 'object' || !Object.hasOwn(answers, id)) return []
  const item = (answers as Record<string, unknown>)[id]
  const values = item && typeof item === 'object' && 'answers' in item ? item.answers : item
  return Array.isArray(values) && values.every(value => typeof value === 'string') ? values : []
}
