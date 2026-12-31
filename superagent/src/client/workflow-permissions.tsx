import { useEffect, useRef, useState } from 'react'
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import { Icon } from './controls.tsx'
import { useComposerDraft } from './composer-drafts.ts'
import type { TaskProject } from '../cluster/model.ts'
import { PERMISSION_MODES, permissionLabel, permissionMode, type PermissionMode } from '../cluster/workflow-permissions.ts'

// Browser drafts are for unassigned conversations only. A project choice is saved on the host.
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

export function PermissionSelect({ value, onChange, disabled = false, hint, saving }: {
  value: PermissionMode; onChange: (mode: PermissionMode) => void; disabled?: boolean; hint?: string; saving?: boolean
}) {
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
      title={[current.description, hint].filter(Boolean).join(' ')} disabled={disabled} aria-busy={saving}
      onClick={() => setOpen(!open)}><Icon name="shield" /><span>{saving ? '保存权限中…' : current.label}</span></button>
    {open && <div className="fc-project-menu fc-permission-menu" role="menu" aria-label="选择操作权限">
      {hint && <p className="fc-field-note" role="presentation">{hint}</p>}
      {PERMISSION_MODES.map(item =>
        <button key={item.id} type="button" role="menuitemradio" aria-checked={item.id === value} tabIndex={-1} title={item.description}
          onClick={() => { onChange(item.id); close() }}><Icon name={item.id === 'auto' ? 'decision' : item.id === 'full' ? 'external' : 'shield'} /><span>{item.label}</span>{item.id === value && <Icon name="check" />}</button>
      )}</div>}
  </div>
}
interface ProjectList { data?: TaskProject[]; error?: Error; reload(): Promise<void> }
interface PermissionEdit { saved?: Pick<TaskProject, 'permission_mode' | 'permission_version'>; saving?: boolean; error?: string }

export function usePermissionDraft(projectId?: string, listing?: ProjectList) {
  const { call, notify } = usePanel()
  const defaults = usePoll(() => call('GET harness-settings'), [])
  const polled = usePoll(() => call('GET projects'), [projectId], projectId && !listing ? 5000 : null)
  const projects = listing ?? polled
  const project = projectId ? projects.data?.find(item => item.id === projectId && !item.deleted_at) : undefined
  // Acknowledged versions win over an older in-flight poll in every mounted composer.
  const [edit, setEdit] = useComposerDraft<PermissionEdit | undefined>(projectId ? 'project-permission:' + projectId : undefined, undefined)
  const active = project && (edit?.saved?.permission_version ?? 0) > (project.permission_version ?? 0) ? edit?.saved : project
  const [selected, setSelected] = useState(savedPermissionDraft)
  const fallback = permissionMode(defaults.data?.permission_mode)
  const value = projectId ? active?.permission_mode ?? fallback
    : selected && selected.settings_version === defaults.data?.version ? selected.mode : fallback
  const projectError = projectId && (projects.error?.message || (projects.data && !project ? '项目已不可用，请重新选择。' : undefined))
  const blocked = !!edit?.saving || !!projectId && (!project || !!projects.error) ||
    !active?.permission_mode && (!defaults.data || !!defaults.error)
  async function onChange(mode: PermissionMode) {
    if (blocked) return
    if (projectId) {
      if (!project || !active) return
      if (active.permission_mode === mode) { setEdit({ saved: edit?.saved }); return }
      setEdit({ saved: edit?.saved, saving: true })
      try {
        const saved = await call('PUT projects/:id/permission', { id: projectId, idempotency_key: crypto.randomUUID(),
          body: { expected_version: active.permission_version ?? 0, permission_mode: mode } })
        setEdit({ saved: { permission_version: saved.permission_version, permission_mode: saved.permission_mode } })
        notify('项目「' + project.name + '」已保存「' + permissionLabel(mode) + '」，适用于所有 Agent 的新工作。')
        void projects.reload()
      } catch (failure) {
        await projects.reload()
        setEdit({ saved: edit?.saved, error: failure instanceof Error ? failure.message : '未能保存项目权限，请重新选择。' })
      }
      return
    }
    if (!defaults.data) return
    const draft = { mode, settings_version: defaults.data.version }
    setSelected(draft)
    try { localStorage.setItem(PERMISSION_DRAFT_KEY, JSON.stringify(draft)) } catch { /* Keep this page usable when storage is unavailable. */ }
  }
  const hint = projectId ? (active?.permission_mode ? '' : '当前沿用全局默认权限。') +
    '选择后，本项目所有 Agent 的新对话轮次、任务和会议都使用该权限。已批准的任务保留原授权。' : undefined
  return { value, onChange, blocked, hint, saving: edit?.saving,
    error: projectError || edit?.error || (!active?.permission_mode ? defaults.error?.message : undefined) }
}
export function WorkflowPermissionBadge({ mode }: { mode?: PermissionMode }) {
  return <span className="fc-context-chip" title="此权限档位由本工作流所有 Agent 继承，已批准的执行范围保持固定。">{permissionLabel(mode)}</span>
}
