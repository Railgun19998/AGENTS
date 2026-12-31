/** No native provider strings, paths or source snippets in the public reason. */
export const readReasons = {
  scope: '读取路径不在允许的项目范围内。',
  excluded: '项目内的文件或目录已被读取规则排除。',
  missing: '项目文件不存在。',
  file: '文件不可用，无法核验其身份、链接或读取锁。',
  format: '文件格式或文本编码不支持本次读取。',
  sensitive: '文件命中敏感内容检查，宿主已自动拦截，未发起人工审批。',
  user_rejected: '用户明确拒绝了本次读取。',
  review_unavailable: '本次读取未取得人工审批决定，未执行。',
  authorization: '本轮读取授权已失效或无法核验。',
  cancelled: '本次读取已取消。',
  unknown: '无法确认读取失败的具体原因。',
}
export type ReadReason = keyof typeof readReasons

/** A closed reason category and optional validated source locator for the task owner. */
export class ProbeDenied extends Error {
  // A project exclusion is still a scope denial to callers of the probe.
  // Preserve the exact cause for per-file receipts without exposing a path.
  readonly reason: ReadReason
  constructor(readonly kind: ReadReason, readonly location?: string) {
    super(readReasons[kind])
    this.reason = kind === 'excluded' ? 'scope' : kind
  }
}
/** This host-only metadata never travels through an ACP frame or tool event. */
export const planningReadFailure = new WeakMap<Error, ProbeDenied>()
