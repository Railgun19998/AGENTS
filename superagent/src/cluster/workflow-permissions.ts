/** Operation permissions are selected by the owner and frozen for the whole workflow. */
import { z } from 'zod'
export const PermissionModeSchema = z.enum(['ask', 'auto', 'full'])
export type PermissionMode = z.infer<typeof PermissionModeSchema>
export const PERMISSION_MODES = [
  { id: 'ask', label: '请求批准', description: '需要授权的操作逐次交给你决定。' },
  { id: 'auto', label: '帮我批准', description: '项目文件夹或获准工作树内的操作自动批准。涉及外部文件或无法确认范围时，由你决定。' },
  { id: 'full', label: '完全访问权限', description: '所有可用操作直接批准，包括访问项目外文件。任务类型和运行环境限制仍然有效。' },
] as const
export const permissionMode = (value?: PermissionMode): PermissionMode => value ?? 'ask'
export const permissionLabel = (value?: PermissionMode): string => PERMISSION_MODES.find(item => item.id === permissionMode(value))!.label
