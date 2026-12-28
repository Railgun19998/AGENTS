import { ClusterError, type TaskGroupDetail } from './model.ts'
import type { PlanningDiagnostic } from './planning-error.ts'
import { NativeProviderFailure } from '../executor/adapters/native-session.ts'

export function noticeCategory(error: unknown, phase: PlanningDiagnostic['phase']) {
  if (error instanceof ClusterError) {
    if (/authoriz|permission|grant|scope_revoked/.test(error.code)) return '执行授权不足'
    if (/^verification_|evidence_review/.test(error.code)) return '验收证据待复核'
    if (/^delivery_|stale_delivery/.test(error.code)) return '交付条件不满足'
  }
  if (phase === 'save') return '总控回复保存失败'
  if (phase === 'output') return '总控返回格式无效'
  if (error instanceof NativeProviderFailure && error.errorClass === 'permission') return '访问权限受限'
  const network = /ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|UND_ERR_SOCKET|fetch failed|network|socket hang up|网络中断|连接中断|连接断开/i
  for (const value of [error, error instanceof Error && error.cause]) {
    if (value instanceof Error && network.test(String((value as NodeJS.ErrnoException).code) + ' ' + value.message)) return '网络连接中断'
  }
  return phase === 'prepare' ? '总控准备失败' : '总控模型调用失败'
}

/** Only the host knows what changed during review. Do not project a future decision. */
export function evidenceReviewNotice(detail: TaskGroupDetail) {
  const p = detail.delivery?.progress
  if (!p) return '已核对现有证据。本次未启动补验、交付或取消任务。'
  const next = p.pending_incidents ? '请核查剩余文件变化的来源和影响。'
    : p.pending_current ? '请根据复核记录处理阻塞项，仅对允许补验的交接补齐证据。'
    : '请核对验收限制和最新交付条件。'
  return [`已复核原始记录。工作项完成 ${p.completed}/${p.total}，验证员报告 ${p.reported}/${p.required} 项通过，宿主已采信 ${p.accepted}/${p.required} 项。`,
    `当前仍有 ${p.pending_incidents} 条文件变化、${p.pending_current} 份当前回执需要处理。` + next,
    '本次仅核查证据，未启动补验、交付或取消任务。'].join('\n\n')
}

/** The rejected model draft and its blocks can claim success. Reconstruct from committed facts only. */
export function deliveryNotice(detail: TaskGroupDetail, error: unknown, phase: PlanningDiagnostic['phase']) {
  const progress = detail.delivery?.progress
  const pending = !!(progress?.pending_current || progress?.pending_incidents)
  const category = phase === 'save' ? '总控回复保存失败' :
    error instanceof ClusterError && noticeCategory(error, phase) === '执行授权不足' ? '执行授权不足' :
    pending ? '验收证据待复核' : '交付条件不满足'
  const code = phase === 'save' ? 'reply_save_failed' : error instanceof ClusterError ? error.code : 'delivery_not_ready'
  const reason = phase !== 'save' && error instanceof ClusterError ? error.message : category
  const lines = ['交付暂未完成', category + '。' + (reason === category ? '' : reason)]
  if (progress) {
    lines.push(`已完成 ${progress.completed}/${progress.total} 个工作项，登记 ${detail.delivery!.artifacts.filter(f => !detail.delivery!.archived_artifact_ids?.includes(f.id)).length} 份成果记录。`)
    if (progress.required) lines.push(`验证员报告 ${progress.reported}/${progress.required} 项通过，宿主已采信 ${progress.accepted}/${progress.required} 项。待复核不等于测试失败。`)
    if (pending) lines.push(`还有 ${progress.pending_incidents} 条文件变化和 ${progress.pending_receipts} 份验收回执待复核。`)
  }
  lines.push('已有成果、报告和用户答复均保留。' + (pending ? '请先复核证据，仅补验缺失部分。' : '请核对最新状态和阻塞原因后再决定。'))
  return { code, category, reason, reply: lines.join('\n\n') }
}
