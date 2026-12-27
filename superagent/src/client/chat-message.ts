import type { ProgressBroadcast } from '../cluster/progress-broadcast.ts'
import type { VisualBlock } from '../cluster/visual-model.ts'
import type { Consultation } from '../cluster/consultations.ts'
import type { ImageFile } from './attachment-images.tsx'

export type WorkState = 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'segment'

export function inputWork(state?: string, approval = false): WorkState | undefined {
  if (state === 'running') return approval ? 'waiting' : 'running'
  if (state === 'replied' || state === 'completed') return 'completed'
  if (state === 'cancelled' || state === 'failed') return state
}

export interface ChatMessage { key: string; order: number; at: string; author: string; recipient?: string; text: string; kind: string; source: string
  sourceKey?: string; submission?: { keys: string[]; state: 'sending' | 'accepted' | 'failed'; attachments: number }; retry?: () => void
  conclusionHistory?: { version: number; text: string }[]
  resendId?: string
  agentId?: string
  images?: ImageFile[]
  recipientAgentId?: string
  peer?: { type: 'question' | 'reply' | 'unavailable'; questionId: string }
  progress?: ProgressBroadcast
  inputId?: string
  workState?: WorkState
  statusAt?: string
  statusTone?: 'waiting' | 'delivered' | 'rejected'
  guidance?: boolean
  consultations?: Consultation[]
  invitedMeeting?: { projectId: string; id: string; topic?: string }
  workItem?: { id: string; index: number; title: string; attempt: number }
  fileChangesRef?: string
  blocks?: VisualBlock[]; scopeId?: string; originalText?: string
  user?: boolean; failure?: boolean; status?: string; busy?: boolean; detail?: string; pending?: boolean; displayText?: string; receipt?: boolean }
