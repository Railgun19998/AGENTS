/** Project selection is explicit at creation; legacy tasks can be assigned once by their owner. */
import { useEffect, useRef, useState } from 'react'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { Button, Icon, Input, Modal, Select } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import type { TaskGroup, PlanStep, HistoryReference, TaskProject as Project, ProjectFolders } from '../cluster/model.ts'
import type { MemoryEntry } from '../cluster/memory-model.ts'

/** Compact project context for a new command. Selecting a project never submits the draft. */
export function ProjectMenu({ value, onChange, disabled = false, projects, projectsError, reloadProjects }: {
  value: string; onChange: (id: string) => void; disabled?: boolean
  projects?: Project[]; projectsError?: Error; reloadProjects?: () => Promise<unknown>
}) {
  const { call } = usePanel(), polled = usePoll(() => call('GET projects'), [], reloadProjects ? null : 5000)
  const data = reloadProjects ? projects : polled.data
  const error = reloadProjects ? projectsError : polled.error
  const reload = reloadProjects ?? polled.reload
  const [open, setOpen] = useState(false), [query, setQuery] = useState(''), [adding, setAdding] = useState(false)
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])
  const select = (id: string) => { onChange(id); setOpen(false); trigger.current?.focus() }
  const current = data?.find(project => project.id === value)
  return <div ref={root} className="fc-project-context" onKeyDown={event => {
    if (event.key === 'Escape' && open) { event.stopPropagation(); setOpen(false); trigger.current?.focus() }
    if (open && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      const items = [...root.current!.querySelectorAll<HTMLButtonElement>('.fc-project-menu button:not(:disabled)')]
      const current = items.indexOf(document.activeElement as HTMLButtonElement), next = current < 0 ? (event.key === 'ArrowDown' ? 0 : items.length - 1) : current + (event.key === 'ArrowDown' ? 1 : -1)
      event.preventDefault(); items[(next + items.length) % items.length]?.focus()
    }
  }}>
    <button ref={trigger} type="button" className="fc-context-chip" data-selected={!!value} aria-label="所属项目" title={current?.name ?? '所属项目'} aria-haspopup="dialog" aria-expanded={open} disabled={disabled} onClick={() => { setQuery(''); setOpen(!open) }}>
      <Icon name="folder" /><span>{current?.name ?? '项目'}</span></button>
    {open && <div className="fc-project-menu" role="dialog" aria-label="选择项目">
      <Input autoFocus aria-label="搜索项目" placeholder="搜索项目" icon={<Icon name="search" size={14} />} value={query} onChange={event => setQuery(event.target.value)} />
      <button type="button" className="fc-project-menu-create" onClick={() => { setOpen(false); setAdding(true) }}><Icon name="folder" />新建项目</button>
      <div className="fc-project-menu-list">{data?.filter(project => project.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())).map(project =>
        <button type="button" key={project.id} aria-pressed={project.id === value} onClick={() => select(project.id)}><Icon name="folder" /><span>{project.name}</span>{project.id === value && <Icon name="check" />}</button>)}
        {!data && !error && <p role="status">正在读取项目…</p>}{data && !data.some(project => project.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) && <p>没有匹配的项目</p>}</div>
      <button type="button" className="fc-project-menu-clear" aria-pressed={!value} onClick={() => select('')}><Icon name="close" /><span>不在项目中工作</span>{!value && <Icon name="check" />}</button>
      {error && <Message error>{error.message}</Message>}
    </div>}
    {adding && <CreateProjectDialog close={() => { setAdding(false); trigger.current?.focus() }} changed={reload} created={project => { onChange(project.id); setAdding(false); trigger.current?.focus() }} />}
  </div>
}

/** Shared by navigation and task project selection; only explicit folder selection is persisted. */
export function CreateProjectDialog({ close, created, changed }: { close: () => void; created: (project: Project) => void; changed: () => Promise<unknown> }) {
  const { call } = usePanel(), action = useMutation(changed)
  const [name, setName] = useState(''), [directory, setDirectory] = useState('')
  const [browsing, setBrowsing] = useState(false), [folders, setFolders] = useState<ProjectFolders>()
  const [path, setPath] = useState(''), [loading, setLoading] = useState(false), [error, setError] = useState('')
  const [folderName, setFolderName] = useState<string>()
  const folderAction = useMutation(async () => {})
  const editing = folderName !== undefined, current = !loading && folders && path === folders.path
  const sequence = useRef(0)
  useEffect(() => () => { sequence.current++ }, [])
  function showFolder(result: ProjectFolders) {
    setFolders(result); setPath(result.path === 'computer' ? '' : result.path)
  }
  async function browse(location?: string) {
    const request = ++sequence.current
    setLoading(true); setError(''); setFolders(undefined)
    try {
      const result = await call('GET project-folders', { query: { path: location } })
      if (request !== sequence.current) return
      showFolder(result)
    } catch (failure) { if (request === sequence.current) setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { if (request === sequence.current) setLoading(false) }
  }
  function createFolder() {
    if (!current || !folders.creatable || !folderName?.trim()) return
    void folderAction.mutate('POST project-folders', { body: { parent: folders.path, name: folderName } }, result => {
      showFolder(result); setFolderName(undefined)
    })
  }
  const openBrowser = () => { setBrowsing(true); void browse(directory || undefined) }
  const selectFolder = () => {
    if (!current || !folders.selectable || editing) return
    setDirectory(folders.path); setBrowsing(false)
    if (!name.trim()) setName(folders.path.split(/[\\/]/).filter(Boolean).at(-1)?.slice(0, 160) ?? '')
  }
  return <Modal open onClose={() => { if (!action.busy && !folderAction.busy) close() }} title="创建项目" closeLabel="关闭" className="fc-dialog fc-project-dialog"
    footer={browsing ? <><Button variant="ghost" disabled={folderAction.busy} onClick={() => { sequence.current++; setFolderName(undefined); setLoading(false); setBrowsing(false) }}>返回</Button>
      <Button key="select-folder" variant="primary" disabled={!current || !folders.selectable || editing} onClick={selectFolder}>选择此文件夹</Button></>
      : <><span className="fc-project-memory"><Icon name="shield" />仅限项目的记忆</span>
        <Button key="create-project" variant="primary" type="submit" form="fc-create-project" disabled={action.busy || !name.trim() || !directory}>{action.busy ? '创建中…' : '创建项目'}</Button></>}>
    {browsing ? <div className="fc-folder-browser"><h3>选择项目文件夹</h3>
      <form className="fc-folder-location" onSubmit={event => { event.preventDefault(); event.stopPropagation(); if (!editing && !loading) void browse(path) }}>
        <Input aria-label="文件夹路径" title={path} placeholder="输入文件夹的绝对路径" disabled={loading || editing} value={path} onChange={event => setPath(event.target.value)} />
        <Button variant="outline" type="submit" disabled={loading || editing || !path.trim()}>前往</Button></form>
      {editing ? <form className="fc-folder-location" onSubmit={event => { event.preventDefault(); event.stopPropagation(); createFolder() }}
        onKeyDown={event => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.stopPropagation(); if (!folderAction.busy) setFolderName(undefined) } }}>
        <Input autoFocus required maxLength={255} aria-label="新文件夹名称" placeholder="输入文件夹名称" disabled={folderAction.busy} value={folderName}
          onChange={event => { setFolderName(event.target.value); folderAction.clearError() }} />
        <Button variant="primary" type="submit" disabled={folderAction.busy || !folderName.trim()}>{folderAction.busy ? '创建中…' : '创建'}</Button>
        <Button disabled={folderAction.busy} onClick={() => setFolderName(undefined)}>取消</Button>
      </form> : <div className="fc-folder-toolbar">
        <Button variant="ghost" disabled={loading || folders?.path === 'computer'} onClick={() => { void browse('computer') }}>此电脑</Button>
        <Button variant="ghost" disabled={loading || folders?.parent === undefined} icon={<Icon name="chevron-up" />} onClick={() => { void browse(folders?.parent) }}>上一级</Button>
        <Button variant="outline" disabled={!current || !folders.creatable} icon={<Icon name="plus" />} onClick={() => { folderAction.clearError(); setFolderName('') }}>新建文件夹</Button>
      </div>}
      {editing && folderAction.error && <Message error>{folderAction.error}</Message>}
      <div className="fc-folder-list" aria-label="文件夹列表" aria-busy={loading}>{loading ? <p role="status">正在读取文件夹…</p>
        : folders?.directories.map(folder => <button type="button" key={folder.path} disabled={editing} onClick={() => { void browse(folder.path) }}><Icon name="folder" /><span>{folder.name}</span><Icon name="chevron-right" /></button>)}
        {!loading && folders?.directories.length === 0 && <p>此文件夹没有子文件夹。</p>}</div>
      {!loading && folders && !folders.selectable && !editing && <p className="fc-folder-hint">{folders.creatable ? '请新建或进入一个项目文件夹后选择。' : '请进入具体项目文件夹后选择。'}</p>}
      {error && <Message error>{error}</Message>}
    </div> : <form id="fc-create-project" className="fc-project-form" onSubmit={event => { event.preventDefault(); event.stopPropagation(); if (!directory) return
      void action.mutate('POST projects', { body: { name, working_directory: directory } }).then(project => { if (project) created(project) })
    }}>
      <label>项目名称<Input autoFocus required maxLength={160} icon={<Icon name="folder" />} placeholder="为项目取个名字" value={name} disabled={action.busy} onChange={event => setName(event.target.value)} /></label>
      <div className="fc-project-source"><span>源文件夹</span>{directory ? <div className="fc-project-folder"><Icon name="folder" size={22} /><div><strong>{directory.split(/[\\/]/).at(-1)}</strong><p>{directory}</p></div>
        <Button variant="ghost" aria-label="更换项目文件夹" disabled={action.busy} onClick={openBrowser}>更换</Button></div>
        : <button type="button" className="fc-project-add" disabled={action.busy} onClick={openBrowser}><span>在此电脑上添加文件夹 <Icon name="chevron-down" size={14} /></span><span className="fc-project-add-badge"><Icon name="folder" size={14} />添加</span></button>}</div>
      <div className="fc-project-note"><Icon name="question" size={22} /><p>项目功能可将聊天、文件和自定义指令集中保存。可将其用于持续进行的工作，或使内容整洁有序。</p></div>
      {action.error && <Message error>{action.error}</Message>}
    </form>}
  </Modal>
}

export function ProjectPicker({ value, onChange, disabled = false }: { value: string; onChange: (id: string) => void; disabled?: boolean }) {
  const { call } = usePanel(), { data, error, reload } = usePoll(() => call('GET projects'), [])
  const [adding, setAdding] = useState(false)
  useEffect(() => { if (!value && data?.length === 1) onChange(data[0]!.id) }, [data, value, onChange])
  return <div className="fc-project-picker">
    <label>所属项目<Select required ariaLabel="所属项目" disabled={disabled} value={value}
      options={[{ value: '', label: '请选择项目' }, ...(data?.map(project => ({ value: project.id, label: project.name })) ?? [])]}
      onChange={onChange} /></label>
    <Button type="button" variant="outline" disabled={disabled} onClick={() => setAdding(true)}>新建项目</Button>
    {adding && <CreateProjectDialog close={() => setAdding(false)} changed={reload} created={project => { onChange(project.id); setAdding(false) }} />}
    {error && <Message error>{error.message}</Message>}
  </div>
}
export function TaskProject({ task, changed }: { task: TaskGroup; changed: () => Promise<unknown> }) {
  const { call } = usePanel(), { data } = usePoll(() => call('GET projects', { query: { include_deleted: '1' } }), [])
  const [project, setProject] = useState(''), action = useMutation(changed)
  const busy = ['running', 'queued'].includes(task.planning?.state ?? '')
  const projectInfo = data?.find(project => project.id === task.project_id)
  return <section className="fc-card"><h3>所属项目：{task.project_id ? (projectInfo?.name ?? task.project_id) + (projectInfo?.deleted_at ? '（已删除）' : '') : '未指定'}</h3>
    {!task.project_id && <><p>任务和原记录保留。选择并确认项目后，总控才能在该项目的新任务中按需查阅它。</p>
      <ProjectPicker value={project} onChange={setProject} disabled={busy || action.busy} />
      <Button variant="outline" disabled={busy || action.busy || !project} onClick={() => { void action.mutate('PUT task-groups/:id/project', {
        id: task.id, body: { expected_version: task.version, project_id: project } }) }}>确认项目归属</Button>
      {busy && <p>请等待总控结束当前处理后指定项目。</p>}{action.error && <Message error>{action.error}</Message>}</>}
  </section>
}

export function HistoryReferences({ taskId, steps }: { taskId: string; steps: PlanStep[] }) {
  const { call } = usePanel(), [entries, setEntries] = useState<MemoryEntry[]>(), [error, setError] = useState('')
  async function read(reference: HistoryReference) {
    setError('')
    try {
      const result = await call('POST task-groups/:id/history/query', { id: taskId, idempotency_key: crypto.randomUUID(),
        body: { action: 'read_history', task_id: reference.source_task_id, source_ids: reference.source_ids } })
      if ('entries' in result) setEntries(result.entries)
    } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) }
  }
  if (!steps.some(step => step.references?.length)) return null
  return <details><summary>交给执行者的历史参考资料</summary>{steps.flatMap(step => (step.references ?? []).map((reference, index) =>
    <div key={`${step.id}:${index}`}><p className="fc-preserve">{step.title}：{reference.text}</p>
      <Button variant="outline" size="sm" onClick={() => { void read(reference) }}>来源任务 {reference.source_task_id} · 原文 {reference.source_ids.map(seq => `#${seq}`).join('、')}</Button></div>))}
    {error && <Message error>{error}</Message>}
    <Modal open={!!entries} onClose={() => setEntries(undefined)} title="历史来源原文" closeLabel="关闭">
      {entries?.map(entry => <article key={entry.seq}><p>任务 {entry.task_group_id} · 原文 #{entry.seq}</p><pre className="fc-preserve">{entry.content}</pre><code>{entry.hash}</code></article>)}
    </Modal>
  </details>
}
