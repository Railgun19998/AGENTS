/** A host-built description of one pinned read. Never copy the tool frame or source into a card. */
export const READ_APPROVAL_METHOD = 'item/fileRead/requestApproval'
const readWarnings = {
  excluded: '文件位于项目内，路径命中了默认排除规则。',
  excluded_sensitive: '项目内的路径命中了排除规则，内容可能包含真实凭据。',
  sensitive_literal: '文件内容可能包含真实凭据，请确认可以发送给所选模型。',
  external: '文件位于当前项目文件夹之外，请核对完整路径。',
  external_sensitive: '文件位于当前项目文件夹之外，内容可能包含真实凭据。',
}
export interface ReadApprovalScope {
  path: string; first: number; last?: number; byteOffset?: number; reason?: keyof typeof readWarnings
}
export type ReviewRead = (scope: ReadApprovalScope, signal: AbortSignal) => Promise<'approve' | 'reject'>

export function readApprovalParams({ path, first, last, byteOffset, reason }: ReadApprovalScope) {
  const range = (last === undefined ? '从第 ' + first + ' 行起' : first === last ? '第 ' + first + ' 行' : '第 ' + first + ' 至 ' + last + ' 行') +
    (byteOffset === undefined ? '' : '，字节偏移 ' + byteOffset)
  return { tool: 'read_file', kind: 'read', path, range,
    reason: (reason ? readWarnings[reason] : '文件命中疑似敏感内容规则。') +
      '允许后，当前运行时及所选模型可读取这次请求的内容。仅对本次读取有效，不允许执行脚本、写入文件或扩大目录权限。' }
}
