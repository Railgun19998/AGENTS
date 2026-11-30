/** Operation permissions are selected by the owner and frozen for the whole workflow. */
import { z } from 'zod'
export const PermissionModeSchema = z.enum(['ask', 'auto', 'full'])
export type PermissionMode = z.infer<typeof PermissionModeSchema>
export const PERMISSION_MODES = [
  { id: 'ask', label: '请求批准', description: '在工作区内操作，工具默认可联网；编辑外部文件等超出执行范围的操作时请求批准。' },
  { id: 'auto', label: '帮我批准', description: '保留工作区沙箱，由风险审查处理请求；需要人工处理时在群聊提示。' },
  { id: 'full', label: '完全访问权限', description: '不限制文件访问和网络，不再请求操作批准；仍受系统及所选执行环境限制。' },
] as const
export const permissionMode = (value?: PermissionMode): PermissionMode => value ?? 'ask'
export const permissionLabel = (value?: PermissionMode): string => PERMISSION_MODES.find(item => item.id === permissionMode(value))!.label
