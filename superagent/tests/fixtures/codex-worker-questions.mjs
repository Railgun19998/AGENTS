/** Local stdio test double. No model, service or command execution. */
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'

const scenario = process.argv[2]
const threadId = 'worker-thread', turnId = 'worker-turn'
const send = (...messages) => process.stdout.write(messages.map(message => JSON.stringify(message) + '\n').join(''))
const question = { type: 'agentMessage', id: 'choice', phase: 'final_answer',
  text: '如何处理项目外的目录？\n- 请求添加\n- 暂不添加', questions: [{ title: '如何处理项目外的目录？', options: ['请求添加', '暂不添加'] }] }
const item = (value, override = {}) => ({ method: 'item/completed', params: { threadId, turnId, item: value, ...override } })
const report = { type: 'agentMessage', id: 'report', phase: 'final_answer',
  text: JSON.stringify({ state: 'blocked', summary: '写入范围未改变。' }) }
const finish = (...before) => send(...before, item(report), { method: 'turn/completed', params: {
  threadId, turn: { id: turnId, status: 'completed',
    items: scenario.startsWith('review-') ? [report] : scenario === 'peer' ? [question, report] : [report, question] },
} })

createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line)
  appendFileSync('protocol.jsonl', line + '\n')
  if (method === 'initialize') send({ id, result: {} })
  if (method === 'config/read') {
    const windows = { sandbox: 'unelevated' }
    send({ id, result: { config: { windows }, layers: [{ name: { type: 'sessionFlags' }, config: { windows } }] } })
  }
  if (method === 'thread/start') {
    if (params.approvalPolicy !== 'never' || params.approvalsReviewer !== 'user' || params.sandbox !== 'read-only') process.exit(71)
    send({ id, result: { thread: { id: threadId }, cwd: params.cwd, approvalPolicy: params.approvalPolicy,
      approvalsReviewer: params.approvalsReviewer, sandbox: { type: 'readOnly', networkAccess: false } } })
  }
  if (method === 'turn/start') {
    if (params.approvalPolicy !== 'never' || params.sandboxPolicy.type !== 'readOnly' || params.sandboxPolicy.networkAccess !== false) process.exit(72)
    send({ id, result: { turn: { id: turnId } } })
    if (scenario.startsWith('review-')) {
      finish({ method: 'item/autoApprovalReview/completed', params: { threadId, turnId, reviewId: 'review-1',
        targetItemId: 'controlled', action: { type: 'command', command: 'private-command' },
        review: { status: scenario.slice(7), rationale: 'private-reason' } } })
      return
    }
    if (scenario === 'rpc') {
      send({ id: 731, method: 'item/tool/requestUserInput', params: { threadId, turnId, itemId: 'choice',
        questions: [{ id: 'real', question: '真实请求？' }] } }, item(question))
      return
    }
    if (scenario === 'ignored') {
      finish(item(question, { turnId: 'stale' }), item(question, { threadId: 'other' }),
        item({ ...question, id: 'no-turn' }, { turnId: null }),
        item({ ...question, id: 'bad', questions: [{ title: 'bad', options: [1] }] }),
        item({ ...question, id: 'secret', questions: [{ title: 'bad', options: [], isSecret: true }] }),
        item({ ...question, id: 'text', questions: undefined, text: JSON.stringify({ questions: question.questions }) }))
      return
    }
    send(item(question), item(question),
      { method: 'item/started', params: { threadId, turnId, item: { id: 'tool', type: 'commandExecution' } } },
      item({ id: 'tool', type: 'commandExecution', status: 'completed', exitCode: 0 }))
    if (scenario === 'expired' || scenario === 'peer') finish()
    if (scenario === 'cancel' || scenario === 'invalid') setTimeout(finish, 100)
  }
  if (id === 731 && result?.answers?.real?.answers?.[0] === '原生回答') finish()
  if (method === 'turn/steer') {
    if (scenario === 'lost') finish()
    else if (scenario === 'late') setTimeout(() => finish({ id, result: { threadId, turnId } }), 100)
    else if (scenario === 'rejected') finish({ id, error: { code: -32001 } })
    else finish({ id, result: { threadId, turnId: scenario === 'mismatch' ? 'different' : turnId } })
  }
})
