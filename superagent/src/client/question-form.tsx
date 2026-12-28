import { useId, useState } from 'react'
import { answerError, type UserQuestion } from '../executor/adapters/user-questions.ts'
import { Button, Icon, Input, Modal, StateDot } from './controls.tsx'
import { Message } from './cluster-actions.tsx'

type Draft = { selected: string[]; text: string }
type Answers = Record<string, string[]>

/** A worker's wording may be rewritten, but each option set belongs to its original question ID. */
export function questionList(raw: unknown, wording?: { id: string; question: string }[]): UserQuestion[] {
  if (!Array.isArray(raw) || !raw.length || raw.some(q => typeof q?.id !== 'string' || !q.id.trim())) return []
  const originals = new Map<string, UserQuestion>(raw.map(q => [q.id, q]))
  const questions = wording ?? raw
  if (questions.length !== raw.length || new Set(questions.map(q => q?.id)).size !== raw.length) return []
  const result: UserQuestion[] = []
  for (const item of questions) {
    const source = originals.get(item?.id)
    if (!source || typeof item.question !== 'string' || !item.question.trim()) return []
    if (source.options != null && (!Array.isArray(source.options) || source.options.some(option =>
      typeof option?.label !== 'string' || !option.label.trim() || option.description != null && typeof option.description !== 'string'))) return []
    result.push({ ...source, question: item.question })
  }
  return result
}

function values(draft?: Draft) {
  if (!draft) return []
  const text = draft.text.trim()
  return text && !draft.selected.includes(text) ? [...draft.selected, text] : draft.selected
}

function OptionLabel({ label }: { label: string }) {
  const recommended = /\s*[(（](?:推荐|recommended)[)）]$/i.exec(label)
  return recommended?.index ? <>{label.slice(0, recommended.index)}<span className="fc-question-recommended">推荐</span></> : label
}

/** Keep the draft with its pending request, including while the modal is dismissed. */
export function QuestionDialog({ open, onOpen, onClose, title, context, reason, status, questions, busy, blocked, error, submitLabel, respond, retry }: {
  open: boolean; onOpen: () => void; onClose: () => void; title: string
  context?: string; reason?: string; status?: string; blocked?: string; error?: string
  questions: UserQuestion[]; busy: boolean; submitLabel: string
  respond: (decision: 'approve' | 'reject', answers?: Answers) => void
  retry?: () => void
}) {
  const group = useId()
  const [drafts, setDrafts] = useState(new Map<string, Draft>())
  const [cancelling, setCancelling] = useState(false)
  const trigger = <div className="fc-question-entry">
    <Icon name="question" size={18} />
    <span id={group}>{questions[0]?.question ?? title}</span>
    <Button variant="outline" size="sm" aria-haspopup="dialog" aria-describedby={group} disabled={busy} onClick={onOpen}>查看问题</Button>
  </div>
  if (!open) return trigger
  const disabled = busy || !!blocked
  const answers = Object.fromEntries(questions.map(q => [q.id, values(drafts.get(q.id))]))
  const errors = new Map(questions.map(q => [q.id, answerError(q, answers[q.id]!)]))
  const complete = !!questions.length && ![...errors.values()].some(Boolean)
  const notes = questions.filter(q => q.optional && !q.options?.length &&
    questions.some(parent => parent.id === q.supplement_for && parent.options?.length && !parent.multi_select))
  const primary = questions.filter(q => !notes.includes(q))
  const footer = <>
    <Button className="fc-question-cancel" disabled={disabled} title="结束本次提问，不发送已填答案"
      aria-busy={busy && cancelling} icon={busy && cancelling ? <StateDot state="ongoing" /> : undefined}
      onClick={() => { setCancelling(true); respond('reject') }}>取消回答</Button>
    {retry && <Button variant="outline" disabled={disabled} onClick={retry}>重试转交</Button>}
    <Button variant="outline" disabled={busy} onClick={onClose}>稍后处理</Button>
    {!status && <Button variant="primary" disabled={disabled || !complete} aria-busy={busy && !cancelling}
      icon={busy && !cancelling ? <StateDot state="ongoing" /> : undefined}
      onClick={() => { setCancelling(false); respond('approve', answers) }}>{submitLabel}</Button>}
  </>
  return <>{trigger}<Modal open className="fc-dialog fc-question-dialog" title={title} titleIcon={<Icon name="question" size={20} />}
    closeLabel="关闭提问，稍后处理" closeDisabled={busy} onClose={onClose} footer={footer}>
    {context && <p className="fc-question-context" title={context}>{context}</p>}
    {reason && (reason.length > 180 || reason.split('\n').length > 3
      ? <details className="fc-question-reason"><summary>查看总控说明</summary><p>{reason}</p></details>
      : <p className="fc-question-reason">{reason}</p>)}
    {blocked && <Message error>{blocked}</Message>}
    {status ? <p role="status">{status}</p> : !questions.length &&
      <Message error>问题内容不完整，请取消本次回答并让总控重新提问。</Message>}
    <div className="fc-questions">{primary.map(({ id, question, options, multi_select, isOther, allow_custom, optional }, index) => {
      const multi = multi_select === true, choices = !!options?.length
      const draft = drafts.get(id) ?? { selected: [], text: '' }
      const update = (next: Draft) => setDrafts(current => new Map(current).set(id, next))
      const error = drafts.has(id) && errors.get(id)
      const errorId = error ? group + '-error-' + index : undefined
      return <fieldset className="fc-chat-question" key={id} disabled={disabled} aria-describedby={errorId}>
        <legend>{primary.length > 1 && <span>{index + 1}. </span>}{question}
          {choices && <small>{multi ? '多选' : '单选'}</small>}{optional && <small>可选</small>}</legend>
        {choices && <div className="fc-option-checklist">
          {options.map(({ label, description }) => <label className="fc-option-check" key={label}>
            <input type={multi ? 'checkbox' : 'radio'} name={group + '-' + index} value={label}
              checked={draft.selected.includes(label)} onChange={event => {
                if (!multi) update({ selected: [label], text: '' })
                else update({ ...draft, selected: event.target.checked
                  ? [...draft.selected, label] : draft.selected.filter(item => item !== label) })
              }} />
            <span><OptionLabel label={label} />{description && <small>{description}</small>}</span>
          </label>)}
        </div>}
        {optional && choices && !multi && !!draft.selected.length &&
          <Button className="fc-question-clear" size="sm" onClick={() => update({ selected: [], text: '' })}>清除选择</Button>}
        {(!choices || isOther !== false && allow_custom !== false) &&
          <Input aria-label={question} aria-invalid={!!error} aria-describedby={errorId} maxLength={4000} value={draft.text}
            icon={choices ? <Icon name="edit" /> : undefined}
            placeholder={!choices ? '请输入回答' : multi ? '补充其他答案' : '或输入其他答案'}
            onChange={event => update({ selected: multi ? draft.selected : [], text: event.target.value })} />}
        {error && <span className="fc-question-error" id={errorId} role="alert">{error}</span>}
        {notes.filter(note => note.supplement_for === id).map((note, i) =>
          <label key={note.id} className="fc-question-note">
            {note.question}（可选）
            <Input aria-label={note.question} maxLength={4000} value={drafts.get(note.id)?.text ?? ''}
              aria-invalid={!!errors.get(note.id)} aria-describedby={errors.get(note.id) ? group + '-note-' + index + '-' + i : undefined}
              placeholder="可留空" onChange={event => {
                const text = event.target.value
                setDrafts(current => new Map(current).set(note.id, { selected: [], text }))
              }} />
            {errors.get(note.id) && <span className="fc-question-error" role="alert" id={group + '-note-' + index + '-' + i}>{errors.get(note.id)}</span>}
          </label>)}
      </fieldset>
    })}</div>
    {error && <Message error>{error}</Message>}
  </Modal></>
}
