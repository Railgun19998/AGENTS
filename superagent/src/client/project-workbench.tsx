/** Each project is a workspace with its own task views and collapsible navigation. */
import { useState } from 'react'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { Button, Icon, Input, Modal } from './controls.tsx'
import { Message, useConversationDeletion, useMutation } from './cluster-actions.tsx'
import { ClusterPage, RuntimeProfilesPage } from './cluster.tsx'
import { MeetingNavigation, MeetingsPage } from './meetings.tsx'
import { WorkspacePage } from './workspace.tsx'
import { AgentsPage } from './agents.tsx'
import { HarnessSettingsPage } from './harness-settings.tsx'
import { ThemeControl } from './theme.tsx'
import { CreateProjectDialog } from './task-projects.tsx'
import { ProviderUsageControl } from './provider-usage.tsx'
import MEETING_STYLE from './meetings.css?raw'
import SHELL from './local.css?raw'
import STYLES from './fluent.css?raw'
import type { TaskProject } from '../cluster/model.ts'

const modules = [{ id: 'tasks', label: '任务中心', icon: 'review' },
  { id: 'meetings', label: '会议室', icon: 'team' },
  { id: 'runtimes', label: '运行时', icon: 'session' }] as const

export function ProjectWorkbench() {
  const { call } = usePanel(), { data: projects, error, reload } = usePoll(() => call('GET projects'), [])
  const [selection, setSelection] = useState<{ projectId?: string; page: string; conversationId?: string; meetingId?: string }>({ page: 'chat' })
  const conversations = usePoll(() => call('GET conversations'), [], 15000)
  const [menu, setMenu] = useState(false), [creating, setCreating] = useState(false), [projectsOpen, setProjectsOpen] = useState(true)
  const action = useMutation(reload)
  const [deleting, setDeleting] = useState<TaskProject>()
  const current = projects?.find(project => project.id === selection.projectId)
  const projectId = current?.id, page = selection.page
  const go = (page: string, id = projectId) => { setSelection({ projectId: page === 'chat' ? undefined : id, page }); setMenu(false); document.getElementById('fc-content')?.focus() }
  const openChat = (conversationId?: string) => { setSelection({ page: 'chat', conversationId }); setMenu(false); void conversations.reload(); document.getElementById('fc-content')?.focus() }
  const items = conversations.data?.items.filter(chat => !chat.project_id) ?? []
  const removal = useConversationDeletion(conversations.reload, id => {
    if (page === 'chat' && selection.conversationId === id) {
      setSelection({ page: 'chat', conversationId: items.find(item => item.id !== id)?.id })
      setMenu(false)
    }
  })
  const chatGroups = () => {
    if (!items.length) return null
    const now = Date.now(), dayMs = 24 * 60 * 60 * 1000
    const buckets: { label: string; items: typeof items }[] = [
      { label: '今天', items: [] },
      { label: '近 7 天', items: [] },
      { label: '更早', items: [] },
    ]
    for (const chat of items) {
      const age = now - new Date(chat.updated_at || chat.created_at).getTime()
      if (age < dayMs) buckets[0]!.items.push(chat)
      else if (age < 7 * dayMs) buckets[1]!.items.push(chat)
      else buckets[2]!.items.push(chat)
    }
    return buckets.filter(bucket => bucket.items.length > 0).map(bucket => <div key={bucket.label}>
      <div className="fc-nav-group-label">{bucket.label}</div>
      {bucket.items.map(chat => <div key={chat.id} className="fc-nav-chat-row"><button type="button"
        className="fc-nav-conversation" title={chat.title} aria-label={`打开对话：${chat.title}`} aria-current={selection.conversationId === chat.id ? 'page' : undefined}
        onClick={() => openChat(chat.id)}><Icon name="message" size={15} /><span>{chat.title}</span></button>
        {removal.button(chat)}
      </div>)}
    </div>)
  }
  return <><style>{SHELL}{STYLES}{MEETING_STYLE}</style><div className="fc-shell">
    <a className="fc-skip" href="#fc-content">跳至主要内容</a>
    <header className="fc-titlebar"><button type="button" className="fc-menu-button" aria-label="切换导航" aria-expanded={menu} aria-controls="fc-utility-navigation fc-navigation" onClick={() => setMenu(!menu)}><Icon name="filter" /></button><span className="fc-app-mark"><Icon name="session" size={16} /></span><strong>AGENTS</strong><span className="fc-local-state"><span />仅本机</span><ThemeControl hidden /></header>
    <div className={`fc-sider${menu ? ' is-open' : ''}`}>
      <div className="fc-sider-brand">
        <div className="fc-sider-brand-main">
          <span className="fc-app-mark"><Icon name="session" size={17} /></span>
          <div className="fc-sider-brand-meta">
            <div className="fc-sider-brand-title"><strong>AGENTS</strong><span className="fc-local-state"><span />仅本机</span></div>
            <div className="fc-sider-brand-sub">多 Agent 协作工作台</div>
          </div>
        </div>
      </div>
      <nav id="fc-utility-navigation" className={`fc-utility-rail${menu ? ' is-open' : ''}`} aria-label="功能导航">
        <div className="fc-utility-grid">
          <button type="button" className="fc-utility-item" title="Agents" aria-label="Agents" aria-current={page === 'agents' ? 'page' : undefined} onClick={() => go('agents')}><Icon name="team" size={17} /><span>Agents</span></button>
          <button type="button" className="fc-utility-item" title="已删除项目" aria-label="已删除项目" aria-current={page === 'deleted' ? 'page' : undefined} onClick={() => go('deleted')}><Icon name="history" size={17} /><span>已删除项目</span></button>
          <button type="button" className="fc-utility-item" title="设置" aria-label="设置" aria-current={page === 'settings' ? 'page' : undefined} onClick={() => go('settings')}><Icon name="settings" size={17} /><span>设置</span></button>
        </div>
        <ProviderUsageControl />
      </nav>
      <nav id="fc-navigation" className={`fc-navigation${menu ? ' is-open' : ''}`} aria-label="主要导航">
        <button type="button" className="fc-new-chat-btn" onClick={() => openChat()}><Icon name="plus" size={15} /><span>新聊天</span></button>
        <div className="fc-nav-scroll">
          <section className="fc-nav-projects" aria-labelledby="fc-projects-title"><div className="fc-nav-caption"><h2 id="fc-projects-title">项目工作空间</h2><button type="button" className="fc-nav-section-toggle" aria-label={projectsOpen ? '折叠项目工作空间' : '展开项目工作空间'} title={projectsOpen ? '折叠项目' : '展开项目'} aria-expanded={projectsOpen} aria-controls="fc-projects-list" onClick={() => setProjectsOpen(!projectsOpen)}><Icon name={projectsOpen ? 'chevron-down' : 'chevron-right'} size={14} /></button></div>
          <div id="fc-projects-list" className="fc-nav-project-children" hidden={!projectsOpen}>
          <Button variant="ghost" onClick={() => setCreating(true)} icon={<Icon name="plus" size={14} />}>新建项目</Button>
          {(error || action.error) && <Message error>{error?.message ?? action.error}</Message>}
          {projects?.map(project => <details key={project.id} className={`fc-nav-project${projectId === project.id ? ' is-active-project' : ''}`}>
            <summary aria-label={`${project.name}工作空间`} onClick={() => go('runtimes', project.id)}>
              <Icon name="folder" size={15} /><span>{project.name}</span>
              <button type="button" className="fc-nav-project-delete" aria-label={`删除项目 ${project.name}`} title="删除项目" disabled={action.busy}
                onClick={event => { event.preventDefault(); event.stopPropagation(); setDeleting(project) }}><Icon name="trash" size={14} /></button>
              <Icon name="chevron-right" size={14} />
            </summary>
            <div className="fc-nav-modules">{modules.map(item => <button type="button" key={item.id} aria-label={`${project.name} · ${item.label}`}
              aria-current={projectId === project.id && page === item.id ? 'page' : undefined} onClick={() => go(item.id, project.id)}><Icon name={item.icon} size={14} /><span>{item.label}</span></button>)}</div>
          </details>)}
          </div></section>
          <section className="fc-nav-recents" aria-labelledby="fc-recents-title"><h2 id="fc-recents-title" className="fc-nav-caption">最近对话</h2>
            {conversations.error && <Message error>{conversations.error.message}</Message>}
            {chatGroups()}
            {conversations.data && !items.length && <p className="fc-nav-empty">未归属项目的聊天保存在这里。</p>}
          </section>
        </div>
        <div className="fc-nav-bottom"><Icon name="shield" size={14} /><div><strong>我怎么可能成为你的AGENT？<span className="fc-nav-quip-line">不行不行！</span><span className="fc-nav-quip-line">（不是不可能？！）</span></strong></div></div>
      </nav>
    </div>
    {menu && <button className="fc-nav-scrim" aria-label="关闭导航" onClick={() => setMenu(false)} />}
    <main id="fc-content" tabIndex={-1} className="fc-content">
      {current && !['chat', 'settings', 'agents', 'deleted', 'runtimes', 'meetings'].includes(page) && <div className="fc-section-heading fc-project-heading"><h1>{current.name}</h1><div className="fc-actions"><Button variant="outline" icon={<Icon name="history" />} onClick={() => go('runtimes')}>历史对话</Button><Button variant="outline" onClick={() => go('workspace')}>新任务</Button></div></div>}
      <MeetingNavigation.Provider value={{
        room: (projectId, meetingId, conversationId) => { setMenu(false); setSelection({ projectId, page: 'meetings', meetingId, conversationId }) },
        runtime: (projectId, conversationId) => { setSelection({ projectId, page: 'runtimes', conversationId }); void conversations.reload() }
      }}>
      <div key={`${projectId}:${page}`}>{page === 'settings' ? <HarnessSettingsPage /> : page === 'agents' ? <RuntimeProfilesPage asAgents />
        : page === 'deleted' ? <DeletedProjects /> : page === 'chat' || !projectId ? <WorkspacePage conversationId={selection.conversationId} onSelect={openChat} />
          : page === 'meetings' ? <MeetingsPage project={projectId} selected={selection.meetingId} source={selection.conversationId} />
          : page === 'workspace' ? <WorkspacePage projectId={projectId} conversationId={selection.conversationId} onSelect={id => { setSelection({ projectId, page: id ? 'runtimes' : 'workspace', conversationId: id }); void conversations.reload() }} />
            : page === 'runtimes' ? <AgentsPage projectId={projectId} asRuntime initialConversationId={selection.conversationId} conversations={conversations.data?.items} reloadConversations={conversations.reload} renderConversation={(id, select) => <WorkspacePage key={id ?? 'new'} projectId={projectId} conversationId={id} onSelect={select} />} /> : <ClusterPage projectId={projectId} compose={() => go('workspace')} />}</div>
      </MeetingNavigation.Provider>
    </main>
    {removal.dialog}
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
