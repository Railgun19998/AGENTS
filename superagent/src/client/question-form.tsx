import { useId, useState } from 'react'
import { answerError, type UserQuestion } from '../executor/adapters/user-questions.ts'
import { Button, Input } from './controls.tsx'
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

export function QuestionForm({ questions, busy, submitLabel, respond }: {
  questions: UserQuestion[]; busy: boolean; submitLabel: string
  respond: (decision: 'approve' | 'reject', answers?: Answers) => void
}) {
  const group = useId()
  const [drafts, setDrafts] = useState(new Map<string, Draft>())
  const answers = Object.fromEntries(questions.map(q => [q.id, values(drafts.get(q.id))]))
  const errors = new Map(questions.map(q => [q.id, answerError(q, answers[q.id]!)]))
  const complete = !!questions.length && ![...errors.values()].some(Boolean)
  return <div className="fc-questions">
    {!questions.length && <Message error>问题内容不完整，请取消本次回答并让总控重新提问。</Message>}
    {questions.map(({ id, question, options, multi_select, isOther, allow_custom }, index) => {
      const multi = multi_select === true, choices = !!options?.length
      const draft = drafts.get(id) ?? { selected: [], text: '' }
      const update = (next: Draft) => setDrafts(current => new Map(current).set(id, next))
      return <fieldset className="fc-chat-question" key={id} disabled={busy}>
        <legend>{questions.length > 1 && <span>{index + 1}. </span>}{question}
          {choices && <small>{multi ? '多选' : '单选'}</small>}</legend>
        {choices && <div className="fc-option-checklist">
          {options.map(({ label, description }) => <label className="fc-option-check" key={label}>
            <input type={multi ? 'checkbox' : 'radio'} name={group + '-' + index} value={label}
              checked={draft.selected.includes(label)} onChange={event => {
                if (!multi) update({ selected: [label], text: '' })
                else update({ ...draft, selected: event.target.checked
                  ? [...draft.selected, label] : draft.selected.filter(item => item !== label) })
              }} />
            <span>{label}{description && <small>{description}</small>}</span>
          </label>)}
        </div>}
        {(!choices || isOther !== false && allow_custom !== false) &&
          <Input aria-label={question} maxLength={4000} value={draft.text}
            placeholder={!choices ? '填写答案' : multi ? '也可以补充其他答案' : '或填写其他答案'}
            onChange={event => update({ selected: multi ? draft.selected : [], text: event.target.value })} />}
        {drafts.has(id) && errors.get(id) && <Message error>{errors.get(id)}</Message>}
      </fieldset>
    })}
    <div className="fc-actions">
      <Button variant="outline" disabled={busy} onClick={() => respond('reject')}>取消回答</Button>
      <Button variant="primary" disabled={busy || !complete} onClick={() => respond('approve', answers)}>{submitLabel}</Button>
    </div>
  </div>
}
