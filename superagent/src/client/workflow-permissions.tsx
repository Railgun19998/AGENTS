import { useEffect, useRef, useState } from 'react'
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import { Icon } from './controls.tsx'
import { PERMISSION_MODES, permissionLabel, permissionMode, type PermissionMode } from '../cluster/workflow-permissions.ts'

const PERMISSION_DRAFT_KEY = 'orchestrator.workflow-permission'
interface PermissionDraft { mode: PermissionMode; settings_version: number }
function savedPermissionDraft(): PermissionDraft | undefined {
  try {
    const stored = JSON.parse(localStorage.getItem(PERMISSION_DRAFT_KEY) ?? 'null') as Partial<PermissionDraft> | null
    const mode = PERMISSION_MODES.find(item => item.id === stored?.mode), version = stored?.settings_version
    if (mode && typeof version === 'number' && Number.isSafeInteger(version) && version >= 0) return { mode: mode.id, settings_version: version }
  } catch { /* Use the saved Harness default when browser storage is unavailable or invalid. */ }
  return undefined
}

export function PermissionSelect({ value, onChange, disabled = false }: { value: PermissionMode; onChange: (mode: PermissionMode) => void; disabled?: boolean }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null)
  const current = PERMISSION_MODES.find(item => item.id === value)!
  useEffect(() => { if (disabled) setOpen(false) }, [disabled])
  useEffect(() => {
    if (!open) return
    root.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')?.focus()
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  function close() { setOpen(false); trigger.current?.focus() }
  return <div ref={root} className="fc-project-context fc-permission-context" onKeyDown={event => {
    if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); close() }
    if (event.key === 'Tab' && open) close()
    if (!disabled && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      if (!open) { setOpen(true); return }
      const items = [...root.current!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')]
      const index = items.indexOf(document.activeElement as HTMLButtonElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1)
      items[(next + items.length) % items.length]?.focus()
    }
  }}>
    <button ref={trigger} type="button" className="fc-context-chip" aria-label="工作流操作权限" aria-haspopup="menu" aria-expanded={open}
      title={current.description} disabled={disabled} onClick={() => setOpen(!open)}><Icon name="shield" /><span>{current.label}</span></button>
    {open && <div className="fc-project-menu fc-permission-menu" role="menu" aria-label="选择操作权限">{PERMISSION_MODES.map(item =>
      <button key={item.id} type="button" role="menuitemradio" aria-checked={item.id === value} tabIndex={-1} title={item.description}
        onClick={() => { onChange(item.id); close() }}><Icon name={item.id === 'auto' ? 'decision' : item.id === 'full' ? 'external' : 'shield'} /><span>{item.label}</span>{item.id === value && <Icon name="check" />}</button>
    )}</div>}
  </div>
}
export function usePermissionDraft() {
  const { call } = usePanel(), { data, error } = usePoll(() => call('GET harness-settings'), [])
  const [selected, setSelected] = useState(savedPermissionDraft)
  function onChange(mode: PermissionMode) {
    if (!data || error) return
    const draft = { mode, settings_version: data.version }
    setSelected(draft)
    try { localStorage.setItem(PERMISSION_DRAFT_KEY, JSON.stringify(draft)) } catch { /* Keep this page usable when storage is unavailable. */ }
  }
  // Explicit settings saves supersede browser choices; existing workflows retain their own snapshots.
  return { value: selected && selected.settings_version === data?.version ? selected.mode : permissionMode(data?.permission_mode), onChange, blocked: !data || !!error }
}
export function WorkflowPermissionBadge({ mode }: { mode?: PermissionMode }) {
  return <span className="fc-context-chip" title="此权限档位由本工作流所有 Agent 继承，已批准的执行范围保持固定。">{permissionLabel(mode)}</span>
}
