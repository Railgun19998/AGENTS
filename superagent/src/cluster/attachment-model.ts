/** Public attachment metadata. File bytes never enter task events or memory summaries. */
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
export const MAX_TEXT_BYTES = 256 * 1024
export const MAX_ATTACHMENTS = 8
export const MAX_TASK_ATTACHMENT_BYTES = 24 * 1024 * 1024
export const ATTACHMENT_ACCEPT = '.pdf,.png,.jpg,.jpeg,.webp,.gif,.txt,.md,.csv,.tsv,.json,.jsonl,.yaml,.yml,.xml,.html,.css,.js,.jsx,.ts,.tsx,.py,.r,.sql,.log,.toml,.ini,.c,.h,.cpp,.cs,.java,.go,.rs,.sh,.ps1'
export interface PdfPage { page: number; text: string; data: string; width: number; height: number }
export interface AttachmentRef {
  id: string; name: string; media_type: string; bytes: number; sha256: string; kind: 'image' | 'text' | 'pdf'; created_at: string; page_count?: number
}
export interface AttachmentUpload { name: string; data: string }
export interface ModelAttachment extends AttachmentRef { data: string; text?: string; pages?: PdfPage[] }
