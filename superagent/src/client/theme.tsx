/** Shared theme preference, including live system and other-tab changes. */
import { useLayoutEffect, useState } from 'react'
import { Select } from './controls.tsx'

export type ThemePreference = 'light' | 'dark' | 'system'
export const THEME_KEY = 'agent-cluster.theme'
export const THEME_OPTIONS = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
] as const
const valid = (value: unknown): ThemePreference => value === 'light' || value === 'dark' ? value : 'system'
function saved(): ThemePreference { try { return valid(localStorage.getItem(THEME_KEY)) } catch { return 'system' } }
export function useThemePreference() {
  const [preference, setPreference] = useState(saved)
  useLayoutEffect(() => {
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    const apply = () => {
      const resolved = preference === 'system' ? media?.matches ? 'dark' : 'light' : preference
      document.documentElement.dataset.clusterTheme = resolved
      document.documentElement.style.colorScheme = resolved
    }
    const stored = (event: StorageEvent) => { if (event.key === THEME_KEY || event.key === null) setPreference(saved()) }
    const changed = () => setPreference(saved())
    apply(); media?.addEventListener('change', apply); window.addEventListener('storage', stored); window.addEventListener('cluster-theme-change', changed)
    return () => { media?.removeEventListener('change', apply); window.removeEventListener('storage', stored); window.removeEventListener('cluster-theme-change', changed) }
  }, [preference])
  function choose(next: string) {
    const value = valid(next)
    setPreference(value)
    try { localStorage.setItem(THEME_KEY, value); window.dispatchEvent(new Event('cluster-theme-change')) } catch { /* The current window still works when storage is unavailable. */ }
  }
  return { preference, choose }
}

export function ThemeControl({ hidden = false }: { hidden?: boolean }) {
  const { preference, choose } = useThemePreference()
  if (hidden) return null
  return <label className="fc-theme-control">外观<Select ariaLabel="外观主题" value={preference} options={THEME_OPTIONS} onChange={choose} /></label>
}
