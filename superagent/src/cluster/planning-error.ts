import { z } from 'zod'
import type { RuntimeId } from './model.ts'

/** Persist only bounded, redacted error metadata, never provider responses or tool output. */
export interface PlanningDiagnostic {
  phase: 'prepare' | 'runtime' | 'output' | 'save'
  runtime?: RuntimeId
  name: string
  message: string
  code?: string
  causes: { name: string; message: string; code?: string }[]
  issues?: { path: string; code: string; message: string }[]
}
const PHASES = { prepare: '总控准备失败', runtime: '总控运行时调用失败', output: '总控结果处理失败', save: '总控结果保存失败' }
export function planningError(error: unknown, phase: PlanningDiagnostic['phase'], runtime?: RuntimeId, secrets: string[] = []) {
  const values = [...secrets, ...Object.entries(process.env).filter(([key]) => /key|token|secret|password|passwd/i.test(key)).map(([, value]) => value ?? '')]
    .filter(value => value.length >= 6).sort((a, b) => b.length - a.length)
  const clean = (text: string, limit = 1600): string => {
    for (const value of values) text = text.replaceAll(value, '[REDACTED]')
    return text.replace(/\b(?:sk-|ghp_|github_pat_)[a-zA-Z0-9_-]{12,}/g, '[REDACTED]')
      .replace(/\bBearer\s+[^\s,;"'`]+/gi, 'Bearer [REDACTED]')
      .replace(/((?:api[_-]?key|password|passwd|secret|(?:access[_-]?)?token|authorization|cookie|密码|密钥)["']?\s*[=:：]\s*["']?)(?:Bearer\s+)?[^\s,;"'`]+/gi, '$1[REDACTED]')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').slice(0, limit)
  }
  const describe = (value: unknown) => {
    const row = value && typeof value === 'object' ? value as { name?: unknown; message?: unknown; code?: unknown } : undefined
    return { name: clean(typeof row?.name === 'string' ? row.name : 'Error', 120),
      message: clean(typeof row?.message === 'string' ? row.message : typeof value === 'string' ? value : '异常未提供可读原因'),
      ...(typeof row?.code === 'string' || typeof row?.code === 'number' ? { code: clean(String(row.code), 120) } : {}) }
  }
  const diagnostic: PlanningDiagnostic = { phase, runtime, ...describe(error), causes: [] }
  const seen = new Set<unknown>([error])
  let cause = error instanceof Error ? error.cause : undefined
  while (cause && !seen.has(cause) && diagnostic.causes.length < 4) {
    seen.add(cause); diagnostic.causes.push(describe(cause))
    cause = cause instanceof Error ? cause.cause : undefined
  }
  if (error instanceof z.ZodError) {
    diagnostic.issues = error.issues.slice(0, 12).map(issue => ({ path: clean(issue.path.map(String).join('.'), 200),
      code: issue.code, message: clean(issue.message, 300) }))
    // Zod's aggregate message may include rejected values; retain field-level validation metadata instead.
    diagnostic.message = '返回结果未通过结构或依赖校验。'
  }
  const safeNative = error instanceof Error && /^(Codex|AGY|模型 API|找不到 Codex|总控请求|规划会话|上次总控|所选运行时)/.test(error.message)
  const reason = diagnostic.issues
    ? '总控返回的结果格式或依赖无效，未保存计划、未授予执行权限。' + diagnostic.issues.map(issue => `${issue.path || '结果'}: ${issue.message}`).join('；')
    : safeNative ? diagnostic.message : `${PHASES[phase]}：${diagnostic.message}`
  return { reason: reason + diagnostic.causes.map(cause => `；原因：${cause.code ? cause.code + ' ' : ''}${cause.message}`).join(''), diagnostic }
}
