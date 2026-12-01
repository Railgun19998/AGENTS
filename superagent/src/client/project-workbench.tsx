/** Each project is a workspace with its own task views and collapsible navigation. */
import { useState } from 'react'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { Button, Icon, Input, Modal } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import { ClusterPage, RuntimeProfilesPage } from './cluster.tsx'
import { WorkspacePage } from './workspace.tsx'
import { AgentsPage } from './agents.tsx'
import { HarnessSettingsPage } from './harness-settings.tsx'
import { ThemeControl } from './theme.tsx'
import { CreateProjectDialog } from './task-projects.tsx'
import { ProjectEnvironmentPage } from './project-environment.tsx'
import { ProviderUsageControl } from './provider-usage.tsx'
import SHELL from './local.css?raw'
import STYLES from './fluent.css?raw'
import type { TaskProject } from '../cluster/model.ts'

const modules = [{ id: 'inbox', label: '待处理事项', icon: 'inbox' }, { id: 'tasks', label: '任务中心', icon: 'review' },
  { id: 'runtimes', label: '运行时', icon: 'session' }, { id: 'environment', label: '执行环境', icon: 'settings' }] as const

export function ProjectWorkbench() {
  const { call } = usePanel(), { data: projects, error, reload } = usePoll(() => call('GET projects'), [])
  const [selection, setSelection] = useState<{ projectId?: string; page: string; conversationId?: string }>({ page: 'chat' })
  const conversations = usePoll(() => call('GET conversations'), [], 15000)
  const [menu, setMenu] = useState(false), [creating, setCreating] = useState(false)
  const action = useMutation(reload)
  const [deleting, setDeleting] = useState<TaskProject>()
  const current = projects?.find(project => project.id === selection.projectId)
  const projectId = current?.id, page = selection.page
  const go = (page: string, id = projectId) => { setSelection({ projectId: page === 'chat' ? undefined : id, page }); setMenu(false); document.getElementById('fc-content')?.focus() }
  const openChat = (conversationId?: string) => { setSelection({ page: 'chat', conversationId }); setMenu(false); void conversations.reload(); document.getElementById('fc-content')?.focus() }
  const chatLinks = () => conversations.data?.items.filter(chat => !chat.project_id).map(chat => <button type="button" key={chat.id}
    className="fc-nav-conversation" title={chat.title} aria-label={`打开对话：${chat.title}`} aria-current={selection.conversationId === chat.id ? 'page' : undefined}
    onClick={() => openChat(chat.id)}><Icon name="message" size={15} /><span>{chat.title}</span></button>)
  return <><style>{SHELL}{STYLES}</style><div className="fc-shell">
    <a className="fc-skip" href="#fc-content">跳至主要内容</a>
    <header className="fc-titlebar"><button type="button" className="fc-menu-button" aria-label="切换导航" aria-expanded={menu} aria-controls="fc-utility-navigation fc-navigation" onClick={() => setMenu(!menu)}><Icon name="filter" /></button><span className="fc-app-mark"><Icon name="session" size={16} /></span><strong>Agent Cluster</strong><span className="fc-titlebar-caption">本地协作工作台</span><span className="fc-local-state"><span />仅本机</span><ThemeControl hidden /></header>
    <nav id="fc-utility-navigation" className={`fc-utility-rail${menu ? ' is-open' : ''}`} aria-label="功能导航">
      <button type="button" title="Agent 对话" aria-label="Agent 对话" aria-current={page === 'chat' || page === 'workspace' ? 'page' : undefined} onClick={() => go('chat')}><Icon name="message" size={20} /><span className="fc-sr-only">Agent 对话</span></button>
      <div className="fc-rail-divider" />
      <button type="button" title="Agents" aria-label="Agents" aria-current={page === 'agents' ? 'page' : undefined} onClick={() => go('agents')}><Icon name="team" size={20} /><span className="fc-sr-only">Agents</span></button>
      <button type="button" title="已删除项目" aria-label="已删除项目" aria-current={page === 'deleted' ? 'page' : undefined} onClick={() => go('deleted')}><Icon name="history" size={20} /><span className="fc-sr-only">已删除项目</span></button>
      <div className="fc-rail-bottom">
        <button type="button" title="设置" aria-label="设置" aria-current={page === 'settings' ? 'page' : undefined} onClick={() => go('settings')}><Icon name="settings" size={20} /><span className="fc-sr-only">设置</span></button>
        <ProviderUsageControl compact />
      </div>
    </nav>
    <nav id="fc-navigation" className={`fc-navigation${menu ? ' is-open' : ''}`} aria-label="主要导航">
      <button type="button" onClick={() => openChat()}><Icon name="plus" /><span>新聊天</span></button>
      <section className="fc-nav-projects" aria-labelledby="fc-projects-title"><h2 id="fc-projects-title" className="fc-nav-caption">项目工作空间</h2>
      <div className="fc-nav-project-children">
      <Button variant="ghost" onClick={() => setCreating(true)} icon={<Icon name="plus" />}>新建项目</Button>
      {(error || action.error) && <Message error>{error?.message ?? action.error}</Message>}
      {projects?.map(project => <details key={project.id} className="fc-nav-project">
        <summary aria-label={`${project.name}工作空间`} onClick={() => go('runtimes', project.id)}>
          <Icon name="folder" /><span>{project.name}</span><Icon name="chevron-right" size={14} />
        </summary>
        <div className="fc-nav-modules">{modules.map(item => <button type="button" key={item.id} aria-label={`${project.name} · ${item.label}`}
          aria-current={projectId === project.id && page === item.id ? 'page' : undefined} onClick={() => go(item.id, project.id)}><Icon name={item.icon} /><span>{item.label}</span></button>)}</div>
        <Button variant="ghost" size="sm" aria-label={`删除项目 ${project.name}`} disabled={action.busy} icon={<Icon name="trash" />} onClick={() => setDeleting(project)}>删除项目</Button>
      </details>)}
      </div></section>
      <section className="fc-nav-recents" aria-labelledby="fc-recents-title"><h2 id="fc-recents-title" className="fc-nav-caption">最近对话</h2>
        {conversations.error && <Message error>{conversations.error.message}</Message>}
        {chatLinks()}
        {conversations.data && !conversations.data.items.some(chat => !chat.project_id) && <p className="fc-nav-empty">未归属项目的聊天保存在这里。</p>}
      </section>
      <div className="fc-nav-bottom"><Icon name="shield" /><div><strong>我怎么可能成为你的AGENT？<span className="fc-nav-quip-line">不行不行！</span><span className="fc-nav-quip-line">（不是不可能？！）</span></strong></div></div>
    </nav>
    {menu && <button className="fc-nav-scrim" aria-label="关闭导航" onClick={() => setMenu(false)} />}
    <main id="fc-content" tabIndex={-1} className="fc-content">
      {current && !['chat', 'settings', 'agents', 'deleted', 'runtimes'].includes(page) && <div className="fc-section-heading fc-project-heading"><h1>{current.name}</h1><div className="fc-actions"><Button variant="outline" icon={<Icon name="history" />} onClick={() => go('runtimes')}>历史对话</Button><Button variant="outline" onClick={() => go('workspace')}>新任务</Button></div></div>}
      <div key={`${projectId}:${page}`}>{page === 'settings' ? <HarnessSettingsPage /> : page === 'agents' ? <RuntimeProfilesPage asAgents />
        : page === 'deleted' ? <DeletedProjects /> : page === 'chat' || !projectId ? <WorkspacePage conversationId={selection.conversationId} onSelect={openChat} />
          : page === 'workspace' ? <WorkspacePage projectId={projectId} conversationId={selection.conversationId} onSelect={id => { setSelection({ projectId, page: id ? 'runtimes' : 'workspace', conversationId: id }); void conversations.reload() }} />
            : page === 'environment' ? <ProjectEnvironmentPage project={current!} changed={reload} />
            : page === 'runtimes' ? <AgentsPage projectId={projectId} asRuntime initialConversationId={selection.conversationId} conversations={conversations.data?.items} reloadConversations={conversations.reload} renderConversation={(id, select) => <WorkspacePage key={id ?? 'new'} projectId={projectId} conversationId={id} onSelect={select} />} /> : <ClusterPage projectId={projectId} inbox={page === 'inbox'} compose={() => go('workspace')} />}</div>
      <footer className="fc-shell-footer">本地开发版 · 成果验收后确认交付 · 局域网功能开发中</footer>
    </main>
    {creating && <CreateProjectDialog close={() => setCreating(false)} changed={reload} created={project => { setCreating(false); go('workspace', project.id) }} />}
    <Modal open={!!deleting} title={`删除项目“${deleting?.name ?? ''}”`} closeLabel="关闭" onClose={() => { if (!action.busy) setDeleting(undefined) }}
      description="项目将从工作空间列表移除。任务和记忆保留，可在“已删除项目”查看；新建同名项目不会混用旧历史。"
      footer={<><Button variant="outline" disabled={action.busy} onClick={() => setDeleting(undefined)}>取消</Button><Button variant="primary" disabled={action.busy} onClick={() => {
        if (deleting) void action.mutate('DELETE projects/:id', { id: deleting.id, body: { expected_version: deleting.version ?? 1 } }).then(result => {
          if (result) { setDeleting(undefined); if (selection.projectId === result.deleted) go('chat') }
        })
      }}>{action.busy ? '正在删除…' : '确认删除项目'}</Button></>}>
      {action.error && <Message error>{action.error}</Message>}
    </Modal>
  </div></>
}

function DeletedProjects() {
  const { call } = usePanel(), { data, error, reload } = usePoll(() => call('GET projects', { query: { include_deleted: '1' } }), [])
  const [selected, setSelected] = useState<string>()
  const [purging, setPurging] = useState<TaskProject>(), [confirmation, setConfirmation] = useState(''), action = useMutation(reload)
  if (selected) return <><Button variant="outline" onClick={() => setSelected(undefined)}>返回已删除项目</Button><ClusterPage projectId={selected} canCreate={false} /></>
  const projects = data?.filter(project => project.deleted_at)
  return <section className="fc-card"><h2>已删除项目</h2><p>项目任务和记忆继续保留，点击项目查看记录。</p>
    {error && <Message error>{error.message}</Message>}{projects?.map(project => <div className="fc-deleted-project-row" key={project.id}>
      <Button variant="outline" onClick={() => setSelected(project.id)}>{project.name} · 查看记录</Button>
      <Button variant="outline" aria-label={`彻底删除项目 ${project.name}`} disabled={action.busy} icon={<Icon name="trash" />} onClick={() => { setPurging(project); setConfirmation('') }}>彻底删除</Button>
    </div>)}
    {projects?.length === 0 && <p>暂无已删除项目。</p>}
    <Modal open={!!purging} title={`彻底删除项目“${purging?.name ?? ''}”`} closeLabel="关闭" onClose={() => { if (!action.busy) setPurging(undefined) }}
      description="项目及其任务、对话、计划、记忆和归档记录将永久删除，无法恢复。不会删除工作目录中的文件。"
      footer={<><Button variant="outline" disabled={action.busy} onClick={() => setPurging(undefined)}>取消</Button><Button variant="primary" disabled={action.busy || !purging || confirmation !== purging.name} onClick={() => {
        if (purging) void action.mutate('DELETE projects/:id/permanent', { id: purging.id, body: { expected_version: purging.version ?? 1, confirm_name: confirmation } })
          .then(result => { if (result) { setPurging(undefined); setConfirmation('') } })
      }}>{action.busy ? '正在删除…' : '确认彻底删除'}</Button></>}>
      <label>输入项目名称以确认<Input autoFocus value={confirmation} maxLength={160} onChange={event => setConfirmation(event.target.value)} /></label>
      {action.error && <Message error>{action.error}</Message>}
    </Modal>
  </section>
}
