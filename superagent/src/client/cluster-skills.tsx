/** Shared project skill library; agents choose references independently. */
import { useState, type FormEvent } from 'react'
import { usePoll } from './api.ts'
import { usePanel } from './provider.tsx'
import { Button, Icon, Input } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import { parseSkillDocument } from '../cluster/skills.ts'
import type { ProjectSkill } from '../cluster/configuration-model.ts'

export function AgentSkillSelection({ ids, setIds, disabled }: { ids: string[]; setIds: (ids: string[]) => void; disabled: boolean }) {
  const { call } = usePanel(), library = usePoll(() => call('GET project-skills'), [])
  const selected = new Set(ids)
  return <fieldset className="fc-text-entries" disabled={disabled || !library.data}><legend>启用项目 Skill</legend>
    <p>单独为此 Agent 选择 Skill，保存 Agent 配置后用于新会话。</p>
    {library.error && <Message error>{library.error.message}</Message>}
    {!library.data && !library.error && <p>正在读取 Skill 库…</p>}
    {library.data?.items.map(skill => <label className="fc-checkbox fc-skill-choice" key={skill.id}><input type="checkbox" checked={selected.has(skill.id)}
      disabled={!selected.has(skill.id) && ids.length >= 32} onChange={event => setIds(event.target.checked ? [...ids, skill.id] : ids.filter(id => id !== skill.id))} />
      <span><strong>{skill.name}</strong><small>{skill.description || '项目共享 Skill'}</small></span></label>)}
    {library.data && !library.data.items.length && <p>尚未安装 Skill，请在 Agents 的 Skill 项安装。</p>}
    {library.data && ids.filter(id => !library.data!.items.some(skill => skill.id === id)).map(id => <label className="fc-checkbox" key={id}><input type="checkbox" checked onChange={() => setIds(ids.filter(item => item !== id))} />已卸载的 Skill，请取消选择</label>)}
  </fieldset>
}

export function ProjectSkillsSection() {
  const { call } = usePanel(), library = usePoll(() => call('GET project-skills'), []), agents = usePoll(() => call('GET agent-profiles'), [])
  const action = useMutation(async () => { await library.reload(); await agents.reload() })
  const [installing, setInstalling] = useState(false), [name, setName] = useState(''), [description, setDescription] = useState(''), [content, setContent] = useState('')
  const [notice, setNotice] = useState(''), [importError, setImportError] = useState(''), [removing, setRemoving] = useState<ProjectSkill>()
  async function install(event: FormEvent) {
    event.preventDefault(); setNotice('')
    if (!library.data) return
    const result = await action.mutate('POST project-skills', { body: { name, description, content, expected_version: library.data.version } })
    if (result) { setInstalling(false); setName(''); setDescription(''); setContent(''); setNotice(`已安装 ${result.name}。请在各 Agent 配置中选择启用。`) }
  }
  return <section className="fc-roles" aria-label="项目 Skill 管理"><div className="fc-section-heading"><div><h3>项目 Skill</h3><p>集中管理此工作台的 Skill 库，所有 Agent 共用安装列表、独立选择启用。</p></div>
    <Button variant="primary" icon={<Icon name="plus" />} disabled={action.busy || !library.data} onClick={() => { setInstalling(!installing); setNotice(''); setImportError('') }}>安装 Skill</Button></div>
    <p className="fc-field-note">支持导入单个 SKILL.md 或填写名称与正文。总控也可根据你的指令安装、卸载 Skill；安装后不会自动为子 Agent 启用。</p>
    {notice && <Message>{notice}</Message>}{(library.error || agents.error || action.error) && <Message error>{library.error?.message ?? agents.error?.message ?? action.error}</Message>}
    {installing && <form className="fc-card fc-form" onSubmit={event => { void install(event) }}><h3>安装到项目 Skill 库</h3>
      <fieldset className="fc-editor-fields" disabled={action.busy}><label>导入 SKILL.md<input type="file" accept=".md,text/markdown,text/plain" onChange={event => {
        const file = event.target.files?.[0]; event.target.value = ''; setImportError('')
        if (!file) return
        if (file.size > 128 * 1024) { setImportError('SKILL.md 不能超过 128 KB。'); return }
        const reader = new FileReader()
        reader.onload = () => { try { const skill = parseSkillDocument(String(reader.result)); setName(skill.name); setDescription(skill.description); setContent(skill.content) }
          catch (error) { setImportError(error instanceof Error ? error.message : '无法读取 SKILL.md。') } }
        reader.onerror = () => setImportError('无法读取 SKILL.md。'); reader.readAsText(file)
      }} /><small>导入名称、描述与正文。附带脚本和资源文件需自行放到实际工作目录。</small></label>
      <label>项目 Skill 名称<Input required maxLength={120} value={name} onChange={event => setName(event.target.value)} /></label>
      <label>项目 Skill 描述<Input maxLength={1000} value={description} onChange={event => setDescription(event.target.value)} /></label>
      <label>项目 Skill 正文<textarea required rows={10} maxLength={16000} value={content} onChange={event => setContent(event.target.value)} /></label></fieldset>
      {importError && <Message error>{importError}</Message>}<div className="fc-actions"><Button type="submit" variant="primary" disabled={action.busy || !name.trim() || !content.trim()}>确认安装 Skill</Button><Button variant="outline" disabled={action.busy} onClick={() => setInstalling(false)}>取消安装</Button></div>
    </form>}
    {!library.data && !library.error && <Message>正在读取 Skill 库…</Message>}
    <div className="fc-skill-list">{library.data?.items.map(skill => {
      const users = agents.data?.filter(agent => agent.skill_ids?.includes(skill.id)).map(agent => agent.name) ?? []
      return <article className="fc-card" key={skill.id}><div className="fc-section-heading"><div><h3>{skill.name}</h3><p>{skill.description || '自定义 Skill'}</p></div>
        <Button variant="outline" disabled={action.busy} aria-label={`卸载 Skill ${skill.name}`} icon={<Icon name="trash" />} onClick={() => setRemoving(skill)}>卸载</Button></div>
        <p className="fc-field-note">{users.length ? `已启用：${users.join('、')}` : '尚无 Agent 启用'}</p><details><summary>查看 Skill 正文</summary><pre className="fc-memory-text">{skill.content}</pre></details>
      </article>
    })}</div>
    {library.data && !library.data.items.length && <div className="fc-card fc-empty"><h3>尚未安装 Skill</h3><p>安装后可在各 Agent 配置中独立启用。</p></div>}
    {removing && <div className="fc-card fc-delete-confirm" role="alert"><h3>卸载 {removing.name}？</h3><p>这会从项目 Skill 库移除，并取消所有 Agent 对它的启用。已确认的执行包保留原快照。</p><div className="fc-actions"><Button variant="outline" disabled={action.busy} onClick={() => setRemoving(undefined)}>保留 Skill</Button>
      <Button variant="primary" disabled={action.busy || !library.data} onClick={() => { if (library.data) void action.mutate('DELETE project-skills/:id', { id: removing.id, body: { expected_version: library.data.version } }).then(result => {
        if (result) { setRemoving(undefined); setNotice(`已卸载 ${removing.name}。`) }
      }) }}>确认卸载 Skill</Button></div></div>}
  </section>
}
