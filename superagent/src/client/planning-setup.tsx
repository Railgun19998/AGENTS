/** Planning mode setup: choose the project and its execution environment before entering the meeting room. */
import { useState } from 'react'
import type { TaskProject } from '../cluster/model.ts'
import { Button, Modal, Select } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import { CreateProjectDialog } from './task-projects.tsx'
import { EnvironmentFields, useEnvironmentDraft } from './project-environment.tsx'

type PlanningSetupProps = {
  open: boolean; onClose: () => void; onConfirm: (projectId: string) => void
  initialProject?: string; projectLocked?: boolean
  projects?: TaskProject[]; projectsError?: Error; reloadProjects: () => Promise<unknown>
}

export function PlanningSetupDialog(props: PlanningSetupProps) {
  return props.open ? <PlanningSetupContent {...props} /> : null
}

function PlanningSetupContent({ onClose, onConfirm, initialProject = '', projectLocked = false, projects, projectsError, reloadProjects }: PlanningSetupProps) {
  const [project, setProject] = useState(initialProject), [adding, setAdding] = useState(false)
  const current = projects?.find(item => item.id === project)
  const draft = useEnvironmentDraft(current)
  const action = useMutation(reloadProjects)
  const ready = !!current && !!draft.current && !action.busy
  async function confirm() {
    if (!current || !draft.current) return
    if (draft.changed) {
      const saved = await action.mutate('PUT projects/:id/environment', { id: current.id, body: { expected_version: current.version ?? 1, environment: JSON.parse(draft.current) } })
      if (!saved) return
    }
    onConfirm(current.id)
  }
  return <>
    <Modal open onClose={() => { if (!action.busy) onClose() }} title="开启规划模式" closeLabel="关闭规划设置" className="fc-dialog fc-plan-setup-dialog"
      description="规划会进入会议室，由总控和规划 Agent 讨论方案。请先确认项目归属和执行环境。"
      footer={<>
        <Button variant="outline" disabled={action.busy} onClick={onClose}>取消</Button>
        <Button variant="primary" disabled={!ready} onClick={() => { void confirm() }}>{action.busy ? '正在保存…' : '开启规划模式'}</Button>
      </>}>
      <div className="fc-form fc-plan-setup">
        <section className="fc-plan-setup-section" aria-label="项目归属">
          <h3>项目归属</h3>
          <div className="fc-plan-setup-row">
            <Select ariaLabel="规划所属项目" value={project} disabled={projectLocked || action.busy} placeholder="请选择项目"
              options={[{ value: '', label: '请选择项目' }, ...(projects ?? []).map(item => ({ value: item.id, label: item.name }))]}
              onChange={setProject} />
            {!projectLocked && <Button variant="outline" size="sm" disabled={action.busy} onClick={() => setAdding(true)}>新建项目</Button>}
          </div>
          {!projects && !projectsError && <p role="status">正在读取项目…</p>}
          {projects && !projects.length && <p>还没有项目，请先新建一个项目。</p>}
          {projectsError && <Message error>{projectsError.message}</Message>}
          {current && <p className="fc-env-dir">项目文件夹：{current.working_directory ?? '尚未设置'}</p>}
        </section>
        <section className="fc-plan-setup-section" aria-label="执行环境">
          <div className="fc-section-heading">
            <h3>执行环境</h3>
            {current && <Button variant="outline" size="sm" disabled={draft.loading} onClick={() => { void draft.refresh() }}>{draft.loading ? '正在读取…' : '刷新环境列表'}</Button>}
          </div>
          {current ? <>
            <EnvironmentFields draft={draft} disabled={action.busy} />
            <p className="fc-plan-setup-note">执行环境是项目设置，确认后会保存到项目，新任务准备执行时使用。</p>
          </> : <p className="fc-plan-setup-note">选择所属项目后可设置执行环境。</p>}
          {(draft.error || action.error) && <Message error>{draft.error || action.error}</Message>}
        </section>
      </div>
    </Modal>
    {adding && <CreateProjectDialog close={() => setAdding(false)} changed={reloadProjects}
      created={created => { setProject(created.id); setAdding(false) }} />}
  </>
}
