import { useState } from 'react'
import type { ChatToolRequest, ChatToolState } from '../cluster/chat-tools.ts'
import { Button, Input } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'

function Request({ id, request, changed }: { id: string; request: ChatToolRequest; changed: () => Promise<unknown> }) {
  const action = useMutation(changed), [answers, setAnswers] = useState<Record<string, string[]>>({})
  const questions = request.method === 'item/tool/requestUserInput'
    ? (request.params.questions ?? []) as { id: string; question: string; multi_select?: boolean; options?: { label: string; description?: string }[] }[] : []
  const respond = (decision: 'approve' | 'reject') => action.mutate('POST conversations/:id/tool-requests/:request/respond', {
    id, request: request.id, body: { decision, ...(questions.length ? { answers } : {}) },
  })
  return <section className="fc-stage" aria-label="普通对话工具请求"><h3>{questions.length ? '总控需要补充信息' : '工具需要批准'}</h3>
    <p>{String(request.params.reason ?? request.params.tool ?? request.params.command ?? '当前运行时请求执行操作。')}</p>
    <details><summary>查看本次操作</summary><pre>{JSON.stringify(request.params, null, 2)}</pre></details>
    {questions.map(question => <label key={question.id}>{question.question}
      {question.options?.length ? <select aria-label={question.question} multiple={question.multi_select} value={question.multi_select ? answers[question.id] ?? [] : answers[question.id]?.[0] ?? ''}
        onChange={event => setAnswers({ ...answers, [question.id]: [...event.target.selectedOptions].map(option => option.value).filter(Boolean) })}>
        {!question.multi_select && <option value="">请选择</option>}{question.options.map(option => <option key={option.label} value={option.label}>{option.label}</option>)}</select>
        : <Input aria-label={question.question} value={answers[question.id]?.[0] ?? ''} onChange={event => setAnswers({ ...answers, [question.id]: [event.target.value] })} />}
    </label>)}
    <div className="fc-actions"><Button variant="primary" disabled={action.busy || questions.some(question => !answers[question.id]?.some(value => value.trim()))} onClick={() => { void respond('approve') }}>{questions.length ? '提交答复' : '允许本次'}</Button>
      <Button disabled={action.busy} onClick={() => { void respond('reject') }}>拒绝</Button></div>
    {action.error && <Message error>{action.error}</Message>}
  </section>
}
export function ChatToolInbox({ id, tools, changed }: { id: string; tools?: ChatToolState; changed: () => Promise<unknown> }) {
  if (!tools?.requests.some(request => request.state === 'pending')) return null
  return <div className="fc-chat-tool-inbox">{tools?.requests.filter(request => request.state === 'pending').map(request => <Request key={request.id} id={id} request={request} changed={changed} />)}
  </div>
}
export function ChatToolRecords({ events }: { events: ChatToolState['events'] }) {
  return events.length ? <details className="fc-stage"><summary>工具记录（{events.length}）</summary>
    <ul>{events.map((event, index) => <li key={index}>{event.tool || event.type}</li>)}</ul>
  </details> : null
}
