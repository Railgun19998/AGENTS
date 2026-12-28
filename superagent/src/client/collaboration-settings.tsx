import { useEffect, useId, useState, type FormEvent } from 'react'
import { availableWorkers, DEFAULT_COLLABORATION_SETTINGS, type CollaborationSettings } from '../cluster/collaboration-limits.ts'
import { usePanel } from './provider.tsx'
import { usePoll } from './api.ts'
import { Message, useMutation } from './cluster-actions.tsx'
import { Button, Icon } from './controls.tsx'
import STYLES from './collaboration-settings.css?raw'

type Key = Exclude<keyof CollaborationSettings, 'version'>
type Field = { key: Key; name: string; help: string; unit: string; min: number; max: number }
const fields: Field[] = [
  { key: 'global_workers', name: '全局并发上限', help: '所有正式任务合计。降低上限不会中断运行中的工作项。', unit: '个', min: 1, max: 8 },
  { key: 'task_workers', name: '单任务并发上限', help: '同时受全局余量和计划批准值限制。', unit: '个', min: 1, max: 8 },
  { key: 'questions', name: '每次执行最多提问', help: '每个工作项的每次尝试单独计数。设为 0 仍可答复。', unit: '次', min: 0, max: 8 },
  { key: 'wait_seconds', name: '单问等待时间', help: '从受理开始计时，含排队。与提问次数一起在新执行时生效。', unit: '秒', min: 15, max: 180 },
  { key: 'peer_slots', name: '同时进行的问答', help: '所有任务共享。满额后新问题排队，已受理的问题继续。', unit: '组', min: 1, max: 8 },
]
type Draft = Record<Key, string | number> & { version: number }
function number(value: number | string) { return /^\d+$/.test(String(value)) ? Number(value) : NaN }
function valid({ key, min, max }: Field, draft: Draft) {
  const value = number(draft[key])
  return Number.isInteger(value) && value >= min && value <= max
}

export function CollaborationEditor() {
  const { call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET collaboration-settings'), [call])
  const action = useMutation(reload)
  const prefix = useId()
  const [draft, setDraft] = useState<Draft>()
  const [accepted, setAccepted] = useState<CollaborationSettings>()
  const [notice, setNotice] = useState('')
  const dirty = !!draft
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])
  if (!data) return error ? <Message error>{error.message}<Button onClick={() => void reload()}>重试</Button></Message>
    : <p role="status">正在读取内部设置…</p>
  // A failed refresh after a successful PUT must not restore the older version.
  const saved = accepted && accepted.version > data.version ? accepted : data
  const current = draft ?? saved
  const conflict = current.version !== saved.version
  const ready = fields.every(field => valid(field, current))
  const defaults = fields.every(({ key }) => number(current[key]) === DEFAULT_COLLABORATION_SETTINGS[key])
  const values = { ...saved }
  for (const { key } of fields) values[key] = number(current[key])
  function edit(next?: Draft, message = '') {
    setDraft(next && (conflict || fields.some(({ key }) => number(next[key]) !== saved[key])) ? next : undefined)
    setNotice(message)
    action.clearError()
  }
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (conflict || !ready || !dirty || action.busy) return
    const result = await action.mutate('PUT collaboration-settings', { body: values }, updated => {
      setAccepted(updated)
      edit(undefined, '内部设置已保存。')
    })
    // A concurrent save may have happened between the last poll and this submission.
    if (!result) await reload()
  }
  function row(field: Field) {
    const { key, name, help, unit, min, max } = field
    const id = prefix + key, value = number(current[key]), invalid = !valid(field, current)
    const change = (next: number | string) => edit({ ...current, [key]: next })
    const step = (n: number) => change(Math.max(min, Math.min(max, Number.isInteger(value) ? value + n : saved[key])))
    return <div key={key} className="fc-collab-row">
      <div>
        <label htmlFor={id}>{name}</label>
        <small id={id + '-hint'}>{help}</small>
        {invalid && <small className="fc-collab-error" id={id + '-error'} role="alert">请输入 {min} 至 {max} 的整数。</small>}
      </div>
      <div className="fc-collab-number">
        <div className="fc-collab-stepper">
          <Button aria-label={'减少' + name} disabled={value <= min} onClick={() => step(-1)}>−</Button>
          <input id={id} name={key} type="number" inputMode="numeric" min={min} max={max} step={1} required title={min + ' 至 ' + max + ' ' + unit}
            aria-invalid={invalid} aria-describedby={id + '-hint' + (invalid ? ' ' + id + '-error' : '')}
            value={current[key]} onChange={event => change(event.target.value)} />
          <Button aria-label={'增加' + name} disabled={value >= max} onClick={() => step(1)}>+</Button>
        </div>{unit}
      </div>
    </div>
  }
  return <form className="fc-collab" noValidate autoComplete="off" aria-busy={action.busy} data-unsaved={dirty || undefined} onSubmit={submit}>
    <style>{STYLES}</style>
    <div className="fc-collab-head">
      <p>仅调整正式工作项的调度与成员问答，不改变已批准的计划和权限。</p>
      <span role="status" className={conflict || !ready ? 'fc-collab-error' : undefined}>
        {conflict ? '设置有更新' : !ready ? '请修正输入' : dirty ? '有未保存的修改' : saved.version ? '已保存' : '使用默认值'}
      </span>
    </div>
    <div className="fc-collab-grid">
      <fieldset disabled={action.busy}>
        <section aria-label="工作项并发">
          <h3><Icon name="network" size={19} />工作项并发<small>下次调度生效</small></h3>
          {fields.slice(0, 2).map(row)}
        </section>
        <section aria-label="成员交流">
          <h3><Icon name="team" size={19} />成员交流<small>仅限同一任务</small></h3>
          {fields.slice(2).map(row)}
        </section>
      </fieldset>
      <Preview settings={ready ? values : undefined} />
    </div>
    {error && <Message error>{error.message}<Button onClick={() => void reload()}>重试</Button></Message>}
    {action.error && !conflict && <Message error>{action.error}</Message>}
    <div className="fc-settings-actions fc-actions">
      <Button variant="outline" disabled={action.busy || defaults || conflict} onClick={() =>
        edit({ ...DEFAULT_COLLABORATION_SETTINGS, version: current.version }, '默认值已填入，保存后生效。')}>恢复默认</Button>
      <span role="status" className={conflict ? 'fc-collab-error' : undefined}>
        {conflict ? '其他页面已更新设置。加载最新值将放弃本地草稿。' : notice}
      </span>
      <Button disabled={action.busy || !dirty} onClick={() => edit()}>{conflict ? '加载最新值' : '撤销修改'}</Button>
      <Button variant="primary" type="submit" disabled={action.busy || conflict || !ready || !dirty}>{action.busy ? '正在保存…' : '保存设置'}</Button>
    </div>
  </form>
}

const scenario = { approved: 6, busy: 3, used: 1, talking: 2 }

/** Simulation parameters live only in this component. */
function Preview({ settings }: { settings?: CollaborationSettings }) {
  const [peers, setPeers] = useState(false)
  const [sim, setSim] = useState(scenario)
  const prefix = useId()
  function slider(key: keyof typeof sim, label: string, unit = '个') {
    const id = prefix + key
    return <div className="fc-collab-slider">
      <label htmlFor={id}>{label}</label><output htmlFor={id}>{sim[key]} {unit}</output>
      <input id={id} type="range" min={key === 'approved' ? 1 : 0} max={8} value={sim[key]}
        onChange={event => setSim({ ...sim, [key]: event.target.valueAsNumber })} />
    </div>
  }
  function result({ global_workers, task_workers, questions, wait_seconds, peer_slots }: CollaborationSettings) {
    const { busy, approved, used, talking } = sim
    if (!peers) {
      const free = Math.max(0, global_workers - busy)
      const go = availableWorkers({ global_remaining: free, task_running: 0, task_workers }, approved)
      return <>
        <strong>可立即启动 <b>{go}</b> 个工作项</strong>
        <Meter parts={[[go, 'go', '可启动'], [8 - go, 'wait', '等待']]} />
        <p>{busy > global_workers ? '其他任务已超过新上限，现有工作继续，待有空位才启动新工作。' :
          `全局还剩 ${free} 个空位，单任务上限 ${task_workers} 个，计划批准 ${approved} 个，取三者最小值。`}</p>
      </>
    }
    const left = Math.max(0, questions - used), slots = Math.max(0, peer_slots - talking)
    return <>
      <strong>{!questions ? '已关闭主动提问' : !left ? '本次提问额度已用完' : !slots ? '新问题需要排队' : '可以立即提问'}</strong>
      {!!questions && <Meter parts={[[Math.min(used, questions), 'used', '已用'], [left, 'go', '剩余']]} />}
      <p>{!left ? '仍可答复其他成员。答复不消耗提问次数。' :
        `还剩 ${slots} 个问答空位。每问最多等待 ${wait_seconds} 秒，排队时间计入等待时间。`}</p>
    </>
  }
  return <aside aria-label="效果试算">
    <h3><Icon name="decision" size={19} />效果试算<Button size="sm" aria-label="重置试算" title="重置试算" onClick={() => setSim(scenario)}><Icon name="refresh" /></Button></h3>
    <div role="group" aria-label="试算场景">
      <Button aria-pressed={!peers} onClick={() => setPeers(false)}>工作项</Button>
      <Button aria-pressed={peers} onClick={() => setPeers(true)}>成员问答</Button>
    </div>
    {peers ? <>
      <p>模拟一次新执行向可用成员提问，假设对方没有待答问题。</p>
      {slider('used', '本次执行已提问', '次')}{slider('talking', '其他正在进行的问答', '组')}
    </> : <>
      <p>假设本任务有 8 个就绪工作项，尚未启动且没有资源冲突。</p>
      {slider('approved', '计划已批准的并发数')}{slider('busy', '其他任务正在运行')}
    </>}
    <div className="fc-collab-result" aria-live="polite" aria-atomic="true">
      {settings ? result(settings) : <><strong>等待有效设置</strong><p>请先修正标出的数值。</p></>}
    </div>
    <small>{peers ? '模型续接不会重置额度。试算不会发送消息。' : '试算使用当前草稿，不会启动工作项或更改计划。'}</small>
  </aside>
}

function Meter({ parts }: { parts: [number, string, string][] }) {
  return <>
    <div className="fc-collab-meter" aria-hidden="true">{parts.map(([count, style]) =>
      Array.from({ length: count }, (_, i) => <i key={style + i} data-part={style} />))}</div>
    <div className="fc-collab-legend">{parts.map(([count, style, label]) =>
      <span key={style}><i data-part={style} />{label} {count}</span>)}</div>
  </>
}
