/** Public CLI identities only; each runtime retains one snapshot bound to its saved entry. */
import type { RuntimeAccount } from '../cluster/runtime-account.ts'

const memory = new Map<string, { scope: string; data: RuntimeAccount }>()
const storageKey = (id: string) => `agents.runtime-account.v1.${id}`
export function readRuntimeAccount(id: string, scope: string): RuntimeAccount | undefined {
  let value: unknown
  try { value = JSON.parse(localStorage.getItem(storageKey(id)) ?? 'null') }
  catch { value = memory.get(id) }
  if (!value || typeof value !== 'object') return
  const snapshot = value as { scope?: unknown; data?: Partial<RuntimeAccount> }, data = snapshot.data
  if (snapshot.scope !== scope || !data || !['available', 'logged_out', 'unavailable', 'unsupported', 'not_installed'].includes(String(data.status))
    || typeof data.detail !== 'string' || typeof data.checked_at !== 'string'
    || [data.email, data.plan, data.auth_method].some(field => field !== undefined && typeof field !== 'string')
    || data.refresh_error && (typeof data.refresh_error.detail !== 'string' || typeof data.refresh_error.checked_at !== 'string')) return
  return { status: data.status!, detail: data.detail, checked_at: data.checked_at, email: data.email, plan: data.plan,
    auth_method: data.auth_method, ...data.refresh_error ? { refresh_error: { detail: data.refresh_error.detail, checked_at: data.refresh_error.checked_at } } : {} }
}
export function saveRuntimeAccount(id: string, scope: string, data: RuntimeAccount): void {
  const snapshot = { scope, data }; memory.set(id, snapshot)
  try { localStorage.setItem(storageKey(id), JSON.stringify(snapshot)) } catch { /* Storage may be disabled; retain this session's snapshot. */ }
}
