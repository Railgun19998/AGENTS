/** Account quota windows and monetary balances are deliberately different measurements. */
import type { RuntimeId } from './model.ts'

export interface UsageLimit {
  id: string; label: string; remaining_percent: number; resets_at?: string
}
export interface UsageBalance { currency: string; total: string; granted: string; topped_up: string }
export interface ProviderUsage {
  id: string; label: string; runtimes: RuntimeId[]; models: string[]; kind: 'quota' | 'balance'
  /** Absent on usage snapshots saved before the configuration flag was added. */
  configured?: boolean
  status: 'available' | 'stale' | 'unavailable' | 'unsupported' | 'unconfigured'
  /** Stale rows keep the original successful checked_at. Only failed_at advances. */
  source: string; detail: string; checked_at: string; failed_at?: string
  limits: UsageLimit[]; balances: UsageBalance[]; credits?: { balance?: string; unlimited: boolean }
}
