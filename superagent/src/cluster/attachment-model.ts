/** Public attachment metadata. File bytes never enter task events or memory summaries. */
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024
export const MAX_TEXT_BYTES = 256 * 1024
export const MAX_TASK_ATTACHMENT_BYTES = 24 * 1024 * 1024
export const ATTACHMENT_BATCH_BUDGET = { bytes: MAX_TASK_ATTACHMENT_BYTES, images: 32, chars: 300000 }
export const ATTACHMENT_ACCEPT = '.pdf,.docx,.xlsx,.pptx,.png,.jpg,.jpeg,.webp,.gif,.txt,.md,.csv,.tsv,.json,.jsonl,.yaml,.yml,.xml,.html,.css,.js,.jsx,.ts,.tsx,.py,.r,.sql,.log,.toml,.ini,.c,.h,.cpp,.cs,.java,.go,.rs,.sh,.ps1'
export interface PdfPage { page: number; text: string; data: string; width: number; height: number }
export interface AttachmentSelection { text_start?: number; text_end?: number; pages?: number[] }
export interface AttachmentRef {
  id: string; name: string; media_type: string; bytes: number; sha256: string; kind: 'image' | 'text' | 'pdf'; created_at: string; page_count?: number
  /** Derived during an ordinary model response; never replaces the immutable source. */
  observation?: { summary: string; turn_id: string; coverage?: AttachmentSelection[] }
  /** Path-backed originals have no SQLite BLOB or eager extraction. */
  file?: import('./file-storage.ts').FileMetadata
  revision?: number
}
export interface AttachmentUpload { name: string; data: string }
/** A referenced original precedes new uploads and appears once per message. */
export function messageAttachmentIds(input: { attachment_ids?: string[]; reference_attachment_ids?: string[] }) {
  return [...new Set([...(input.reference_attachment_ids ?? []), ...(input.attachment_ids ?? [])])]
}
export interface ModelAttachment extends AttachmentRef { data: string; text?: string; pages?: PdfPage[]; selection?: AttachmentSelection
  /** Invocation-only delivery projection, never persisted as source metadata. */
  omit_source_text?: boolean; omit_images?: boolean
}
