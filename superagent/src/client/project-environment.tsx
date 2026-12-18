/** Project execution defaults, saved separately from already approved task snapshots. */
import { useEffect, useRef, useState } from 'react'
import type { EnvironmentCatalog, ProjectEnvironment, TaskProject } from '../cluster/model.ts'
import { usePanel } from './provider.tsx'
import { Button, Icon, Modal } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'

export function projectEnvironmentLabel(environment?: ProjectEnvironment): string {
  return !environment || environment.kind === 'local' ? '本机默认环境' : environment.kind === 'conda' ? `Conda · ${environment.prefix}`
    : `Docker · ${environment.container_id.slice(0, 12)} · ${environment.directory}`
}

function ProjectEnvironmentForm({ project, changed, inModal = false, onClose }: { project: TaskProject; changed: () => Promise<unknown>; inModal?: boolean; onClose?: () => void }) {
  const { call } = usePanel(), action = useMutation(changed)
  const [kind, setKind] = useState<ProjectEnvironment['kind']>(project.environment?.kind ?? 'local')
  const [value, setValue] = useState(JSON.stringify(project.environment ?? { kind: 'local' }))
  const [catalog, setCatalog] = useState<EnvironmentCatalog>(), [loading, setLoading] = useState(false), [error, setError] = useState(''), [saved, setSaved] = useState(false)
  const sequence = useRef(0)
  useEffect(() => { setKind(project.environment?.kind ?? 'local'); setValue(JSON.stringify(project.environment ?? { kind: 'local' })) }, [project.id, project.version])
  async function refresh() {
    const request = ++sequence.current; setLoading(true); setError('')
    try { const result = await call('GET projects/:id/environments', { id: project.id }); if (request === sequence.current) setCatalog(result) }
    catch (failure) { if (request === sequence.current) setError(failure instanceof Error ? failure.message : String(failure)) }
    finally { if (request === sequence.current) setLoading(false) }
  }
  useEffect(() => { void refresh(); return () => { sequence.current++ } }, [project.id])
  const options = kind === 'conda' ? catalog?.conda.environments : kind === 'docker' ? catalog?.docker.containers : undefined
  const selected = value ? JSON.parse(value) as ProjectEnvironment : undefined
  const current = selected?.kind === kind ? value : ''
  return <form className="fc-form" onSubmit={event => { event.preventDefault(); if (!current) return
    setSaved(false); void action.mutate('PUT projects/:id/environment', { id: project.id, body: { expected_version: project.version ?? 1, environment: JSON.parse(current) } }).then(result => { if (result) setSaved(true) })
  }}>
    <div className="fc-section-heading">
      {inModal ? <p className="fc-env-dir">项目文件夹：{project.working_directory ?? '尚未设置'}</p> : <h2>项目执行环境</h2>}
      <Button variant="outline" size={inModal ? 'sm' : 'md'} disabled={loading} onClick={() => { void refresh() }}>{loading ? '正在读取…' : '刷新环境列表'}</Button>
    </div>
    {!inModal && <p>项目文件夹：{project.working_directory ?? '尚未设置'}</p>}
    <label>环境类型<select value={kind} disabled={action.busy} onChange={event => { const next = event.target.value as ProjectEnvironment['kind']; setKind(next); setValue(next === 'local' ? JSON.stringify({ kind: 'local' }) : ''); setSaved(false) }}>
      <option value="local">本机默认环境</option><option value="conda">Conda 环境</option><option value="docker">Docker 容器</option></select></label>
    {kind !== 'local' && <><label>{kind === 'conda' ? 'Conda 环境' : 'Docker 容器'}<select value={current} disabled={loading || action.busy} onChange={event => { setValue(event.target.value); setSaved(false) }}>
      <option value="">请选择{kind === 'conda' ? '环境' : '容器'}</option>
      {current && !options?.some(option => JSON.stringify(option.value) === current) && <option value={current}>{projectEnvironmentLabel(selected)}（已保存，请刷新确认可用性）</option>}
      {options?.map(option => <option key={JSON.stringify(option.value)} value={JSON.stringify(option.value)}>{option.label}</option>)}
    </select></label><p role="status">{loading ? '正在读取可用环境…' : kind === 'conda' ? catalog?.conda.detail : catalog?.docker.detail}</p></>}
    {kind === 'docker' && <p>选择已有 Linux 容器，并将此项目文件夹绑定到容器。Codex、Claude、agy 需要已在容器内安装和登录；API / DSH 的模型连接由本机管理，代码命令在容器执行。</p>}
    <p>新任务准备执行时使用此设置。已确认的任务继续使用原环境；环境不可用时停止并报告原因。</p>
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
  const label = kind === 'conda' ? '执行环境 · Conda' : kind === 'docker' ? '执行环境 · Docker' : '执行环境'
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
