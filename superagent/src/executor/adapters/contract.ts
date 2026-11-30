/** Reserved M2 port. Providers implement their official runtime, never a second host tool loop. */
import type { Assignment, Ticket } from '../../core/model.ts'
import type { ExecutionEnvelope, ExecutionGrant, RuntimeId } from '../../cluster/model.ts'

export type CapabilityState = 'verified' | 'unsupported' | 'unverified'
export interface AdapterCapabilities {
  runtime: RuntimeId
  version: string | null
  checked_at: string | null
  start: CapabilityState
  stream: CapabilityState
  native_approval: CapabilityState
  followup: CapabilityState
  interrupt: CapabilityState
  recovery: CapabilityState
  evidence: string[]
}
export interface RuntimeHandle {
  runtime: RuntimeId; ticket_id: string; assignment_id: string; generation: number
  session_id: string; turn_id: string | null
}
export interface NativeRequestResponse {
  request_id: string; assignment_id: string; generation: number; approval_id: string
  decision: 'approve' | 'reject'; target_hash: string
}
export interface RuntimeAdapter {
  capabilities(): Promise<AdapterCapabilities>
  start(ticket: Ticket, assignment: Assignment, envelope: ExecutionEnvelope, grant: ExecutionGrant): Promise<RuntimeHandle>
  sendInput(handle: RuntimeHandle, input: { id: string; text: string; scope_hash: string }): Promise<void>
  respond(handle: RuntimeHandle, response: NativeRequestResponse): Promise<void>
  interrupt(handle: RuntimeHandle): Promise<{ acknowledged: boolean; native_receipt: string | null }>
  inspect(handle: RuntimeHandle): Promise<{ state: 'running' | 'idle' | 'ended' | 'unknown'; native_receipt: string | null }>
}

/** Business execution stays disabled; text-only planning uses the official agy CLI adapter. */
export interface AntigravityCliConfig {
  runtime: 'antigravity_cli'
  enabled: false
  executable: string | null
  protocol: 'agy-stream-json'
}
export const ANTIGRAVITY_PLACEHOLDER: AntigravityCliConfig = {
  runtime: 'antigravity_cli', enabled: false, executable: null, protocol: 'agy-stream-json',
}
