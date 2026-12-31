import { useState } from 'react'
import type { ChatToolRequest, ChatToolState } from '../cluster/chat-tools.ts'
import { Button } from './controls.tsx'
import { Message, useMutation } from './cluster-actions.tsx'
import { QuestionDialog, questionList } from './question-form.tsx'
import { READ_APPROVAL_METHOD } from '../cluster/read-approval.ts'
import { GIT_APPROVAL_METHOD } from '../cluster/tool-names.ts'

type QuestionState = 'open' | 'later' | 'answered'
function Request({ id, request, changed, open, setState, error }: {
  id: string; request: ChatToolRequest; changed: () => Promise<unknown>; open: boolean; setState: (state: QuestionState) => void; error?: Error
}) {
  const action = useMutation(changed)
  const question = request.method === 'item/tool/requestUserInput'
  const respond = (decision: 'approve' | 'reject', answers?: Record<string, string[]>) => action.mutate('POST conversations/:id/tool-requests/:request/respond', {
    id, request: request.id, body: { decision, ...(answers ? { answers } : {}) },
  }, question ? () => setState('answered') : undefined)
  if (question) return <QuestionDialog key={JSON.stringify(request.params.questions)} open={open} onOpen={() => setState('open')}
    onClose={() => setState('later')} title="总控需要补充信息"
    blocked={error && '刷新失败：' + error.message + '。恢复连接后才能回答。'}
    reason={typeof request.params.reason === 'string' ? request.params.reason : undefined}
    questions={questionList(request.params.questions)} busy={action.busy} error={action.error} submitLabel="提交答复" respond={respond} />
  return <section className="fc-stage" aria-label="普通对话工具请求"><h3>工具需要批准</h3>
    {request.method === READ_APPROVAL_METHOD && <p><code>{String(request.params.path)}</code> · {String(request.params.range)}</p>}
    {request.method === GIT_APPROVAL_METHOD && <p>项目目录 <code>{String(request.params.cwd)}</code>
      {typeof request.params.common_directory === 'string' && <> · 共享 Git 目录 <code>{request.params.common_directory}</code></>}</p>}
    <p>{String(request.params.reason ?? request.params.tool ?? request.params.command ?? '当前运行时请求执行操作。')}</p>
    <details><summary>查看本次操作</summary><pre>{JSON.stringify(request.params, null, 2)}</pre></details>
    <div className="fc-actions"><Button variant="primary" disabled={action.busy} onClick={() => { void respond('approve') }}>允许本次</Button>
      <Button disabled={action.busy} onClick={() => { void respond('reject') }}>拒绝</Button></div>
    {action.error && <Message error>{action.error}</Message>}
  </section>
}
export function ChatToolInbox({ id, tools, changed, error }: { id: string; tools?: ChatToolState; changed: () => Promise<unknown>; error?: Error }) {
  // A successful response settles the form even if the subsequent conversation refresh fails.
  const [states, setStates] = useState(new Map<string, QuestionState>())
  const pending = tools?.requests.filter(request => request.state === 'pending' && states.get(request.id) !== 'answered')
  if (!pending?.length) return null
  const current = pending.find(request => request.method === 'item/tool/requestUserInput' && states.get(request.id) !== 'later')
  return <div className="fc-chat-tool-inbox">{pending.map(request => <Request key={request.id} id={id} request={request}
    changed={changed} error={error} open={request === current} setState={state => setStates(previous => new Map(previous).set(request.id, state))} />)}
  </div>
}
export function ChatToolRecords({ events }: { events: ChatToolState['events'] }) {
  return events.length ? <details className="fc-stage"><summary>工具记录（{events.length}）</summary>
    <ul>{events.map((event, index) => <li key={index}>{event.tool || event.type}</li>)}</ul>
  </details> : null
}
