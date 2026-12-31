/** Project execution defaults, saved separately from already approved task snapshots. */
import { useEffect, useRef, useState } from 'react'
import type { EnvironmentCatalog, ProjectEnvironment, TaskProject } from '../cluster/model.ts'
import type { GitPreview, GitPreviewInput } from '../cluster/workspace-git.ts'
import { usePanel } from './provider.tsx'
import { Button, Icon, Modal, Select } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'

export function projectEnvironmentLabel(environment?: ProjectEnvironment): string {
  return !environment || environment.kind === 'local' ? '本机默认环境' : environment.kind === 'conda' ? `Conda · ${environment.prefix}`
    : `Docker · ${environment.container_id.slice(0, 12)} · ${environment.directory}`
}

/** Editable draft of a project's execution environment, with the catalog of available Conda environments and Docker containers. */
export function useEnvironmentDraft(project?: TaskProject) {
  const { call } = usePanel()
  const initial = JSON.stringify(project?.environment ?? { kind: 'local' })
  const [kind, setKind] = useState<ProjectEnvironment['kind']>(project?.environment?.kind ?? 'local')
  const [value, setValue] = useState(initial)
  const [catalog, setCatalog] = useState<EnvironmentCatalog>(), [loading, setLoading] = useState(false), [error, setError] = useState('')
  const sequence = useRef(0)
  useEffect(() => { setKind(project?.environment?.kind ?? 'local'); setValue(JSON.stringify(project?.environment ?? { kind: 'local' })) }, [project?.id, project?.version])
  async function refresh() {
    if (!project) return
    const request = ++sequence.current; setLoading(true); setError('')
    try { const result = await call('GET projects/:id/environments', { id: project.id }); if (request === sequence.current) setCatalog(result) }
    catch (failure) { if (request === sequence.current) setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { if (request === sequence.current) setLoading(false) }
  }
  useEffect(() => { setCatalog(undefined); setError(''); setLoading(false); void refresh(); return () => { sequence.current++ } }, [project?.id])
  const selected = value ? JSON.parse(value) as ProjectEnvironment : undefined
  const current = selected?.kind === kind ? value : ''
  return { kind, setKind, value, setValue, selected, current, changed: !!current && current !== initial, catalog, loading, error, refresh }
}
export type EnvironmentDraft = ReturnType<typeof useEnvironmentDraft>

export function EnvironmentFields({ draft, disabled = false, onEdit }: { draft: EnvironmentDraft; disabled?: boolean; onEdit?: () => void }) {
  const { kind, current, selected, catalog, loading } = draft
  const options = kind === 'conda' ? catalog?.conda.environments : kind === 'docker' ? catalog?.docker.containers : undefined
  return <>
    <label>环境类型<Select value={kind} disabled={disabled}
      options={[{ value: 'local', label: '本机默认环境' }, { value: 'conda', label: 'Conda 环境' }, { value: 'docker', label: 'Docker 容器' }]}
      onChange={next => { const env = next as ProjectEnvironment['kind']; draft.setKind(env); draft.setValue(env === 'local' ? JSON.stringify({ kind: 'local' }) : ''); onEdit?.() }} /></label>
    {kind !== 'local' && <><label>{kind === 'conda' ? 'Conda 环境' : 'Docker 容器'}<Select value={current} disabled={loading || disabled}
      options={[
        { value: '', label: `请选择${kind === 'conda' ? '环境' : '容器'}` },
        ...(current && !options?.some(option => JSON.stringify(option.value) === current)
          ? [{ value: current, label: `${projectEnvironmentLabel(selected)}（已保存，请刷新确认可用性）` }] : []),
        ...(options?.map(option => ({ value: JSON.stringify(option.value), label: option.label })) ?? []),
      ]}
      onChange={next => { draft.setValue(next); onEdit?.() }} /></label><p role="status">{loading ? '正在读取可用环境…' : kind === 'conda' ? catalog?.conda.detail : catalog?.docker.detail}</p></>}
    {kind === 'docker' && <p>选择已有 Linux 容器，并将此项目文件夹绑定到容器。Codex、Claude、agy 需要已在容器内安装和登录；API / DSH 的模型连接由本机管理，代码命令在容器执行。</p>}
  </>
}

function ProjectGitSettings({ project }: { project: TaskProject }) {
  const command = useMutation(async () => {})
  const [operation, setOperation] = useState<GitPreviewInput['action']>('init')
  const [selection, setSelection] = useState('')
  const [preview, setPreview] = useState<GitPreview>()
  const [saved, setSaved] = useState(false)
  const labels = { init: '仅初始化本地仓库', initial: '创建首个基线提交', manage: '启用 Git Worktree 执行', disable: '停止工作树管理' }
  const descriptions = {
    init: '仅在当前项目根创建空仓库。不会暂存或提交文件。',
    initial: '仅在空仓库提交下面列出的单个文件。保留原有索引，不会推送。',
    manage: '并发开发时，宿主使用独立工作树和本地 Git 对象管理版本。保留未提交修改，不切换用户分支，不修改主索引，不推送。',
    disable: '停用后无法启动新的并发开发。已批准的工作树任务将停止使用该授权，未交付修改继续保留。',
  }
  const body = { action: operation, expected_version: project.version ?? 1,
    files: operation === 'initial' ? selection.split(/\r?\n/).map(p => p.trim()).filter(Boolean) : [] }
  const reset = () => { setPreview(undefined); setSaved(false); command.clearError() }
  return <details>
    <summary>项目 Git 管理</summary>
    <p>串行开发直接修改项目原目录，取消不会自动回滚。并发开发必须启用 Git Worktree，需要本地仓库已有提交。以下操作由项目所有者确认。</p>
    <label>操作<Select value={operation} disabled={command.busy}
      options={Object.entries(labels).map(([value, label]) => ({ value, label }))}
      onChange={next => { reset(); setOperation(next as GitPreviewInput['action']) }} /></label>
    <p>{descriptions[operation]}</p>
    {operation === 'initial' && <label>基线文件，每行一个项目相对路径
      <textarea rows={4} disabled={command.busy} value={selection} onChange={e => { reset(); setSelection(e.target.value) }} />
    </label>}
    {preview && <div style={{ overflowWrap: 'anywhere' }}>
      <p>{project.name} · {labels[preview.action]} {preview.head?.slice(0, 12) ?? preview.ref}</p>
      {preview.files.map(f => <p key={f.path}>{f.path} · SHA-256 {f.sha256}</p>)}
    </div>}
    {preview ? <Button type="button" variant="primary" disabled={command.busy}
      onClick={() => { void command.mutate('PUT projects/:id/git', { id: project.id,
        body: { ...body, approved: true, basis: preview.basis } }, () => { reset(); setSaved(true) }) }}>
      确认{labels[operation]}</Button> :
      <Button type="button" variant="outline" disabled={command.busy || operation === 'initial' && !body.files.length}
        onClick={() => { reset(); void command.mutate('POST projects/:id/git/preview', { id: project.id, body }, setPreview) }}>
        核对项目和范围</Button>}
    {command.error && <Message error>{command.error}</Message>}
    {saved && <Message>已完成{labels[operation]}。</Message>}
  </details>
}

function ProjectEnvironmentForm({ project, changed, inModal = false, onClose }: { project: TaskProject; changed: () => Promise<unknown>; inModal?: boolean; onClose?: () => void }) {
  const action = useMutation(changed), draft = useEnvironmentDraft(project)
  const [saved, setSaved] = useState(false)
  const { current, loading, error } = draft
  return <form className="fc-form" onSubmit={event => { event.preventDefault(); if (!current) return
    setSaved(false); void action.mutate('PUT projects/:id/environment', { id: project.id, body: { expected_version: project.version ?? 1, environment: JSON.parse(current) } }).then(result => { if (result) setSaved(true) })
  }}>
    <div className="fc-section-heading">
      {inModal ? <p className="fc-env-dir">项目文件夹：{project.working_directory ?? '尚未设置'}</p> : <h2>项目执行环境</h2>}
      <Button variant="outline" size={inModal ? 'sm' : 'md'} disabled={loading} onClick={() => { void draft.refresh() }}>{loading ? '正在读取…' : '刷新环境列表'}</Button>
    </div>
    {!inModal && <p>项目文件夹：{project.working_directory ?? '尚未设置'}</p>}
    <EnvironmentFields draft={draft} disabled={action.busy} onEdit={() => setSaved(false)} />
    <p>新任务准备执行时使用此设置。已确认的任务继续使用原环境；环境不可用时停止并报告原因。</p>
    {project.working_directory && project.environment?.kind !== 'docker' &&
      <ProjectGitSettings key={project.id + ':' + (project.version ?? 1)} project={project} />}
    {(error || action.error) && <Message error>{error || action.error}</Message>}{saved && <Message>项目执行环境已保存。</Message>}
    <div className="fc-actions">
      {onClose && <Button variant="outline" disabled={action.busy} onClick={onClose}>关闭</Button>}
      <Button variant="primary" type="submit" disabled={action.busy || !current}>{action.busy ? '正在保存…' : '保存执行环境'}</Button>
    </div>
  </form>
}

export function ProjectEnvironmentPage({ project, changed }: { project: TaskProject; changed: () => Promise<unknown> }) {
  return <section className="fc-card"><ProjectEnvironmentForm project={project} changed={changed} /></section>
}

export function ProjectEnvironmentControl({ project, changed, disabled = false }: { project?: TaskProject; changed: () => Promise<unknown>; disabled?: boolean }) {
  const [open, setOpen] = useState(false)
  useEffect(() => { if (!project) setOpen(false) }, [project])
  const kind = project?.environment?.kind
  const label = kind === 'conda' ? 'Conda' : kind === 'docker' ? 'Docker' : project ? '本机' : '执行环境'
  return <>
    <button type="button" className="fc-context-chip fc-env-chip" data-selected={!!kind && kind !== 'local'}
      aria-label="执行环境" aria-haspopup="dialog" aria-expanded={open}
      title={project ? `执行环境：${projectEnvironmentLabel(project.environment)}` : '选择所属项目后可设置执行环境'}
      disabled={disabled || !project} onClick={() => setOpen(true)}>
      <Icon name="settings" size={14} /><span>{label}</span>
    </button>
    <Modal open={open && !!project} onClose={() => setOpen(false)} title={`项目执行环境${project ? ` · ${project.name}` : ''}`} closeLabel="关闭执行环境设置" className="fc-dialog fc-env-dialog">
      {project && <ProjectEnvironmentForm project={project} changed={changed} inModal onClose={() => setOpen(false)} />}
    </Modal>
  </>
}
