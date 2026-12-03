/** Replay a saved legacy stage approval in an isolated Store; never sends QQ or invokes a model. */
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'
import { Store } from '../src/app/store.ts'
import { QQApprovals as SourceApprovals } from '../src/cluster/qq-approvals.ts'
import { digest } from '../src/cluster/engine.ts'
import { family } from '../src/kv.ts'

const candidateMode = process.argv.includes('--candidate')
let QQApprovals = SourceApprovals
if (candidateMode) {
  const ts = (await import('typescript')).default
  const path = resolve('.cache/input-output-upgrade/qq-approval-cards/app/local-host.js'), text = readFileSync(path, 'utf8')
  const ast = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  const node = ast.statements.find(node => ts.isVariableStatement(node) && node.declarationList.declarations[0]?.name.getText(ast) === 'QQApprovals')
  const card = await import(pathToFileURL(resolve('.cache/input-output-upgrade/qq-approval-cards/app/qq-approval-card.js')).href)
  QQApprovals = new Function('randomBytes', 'digest$1', 'actions', 'approvalPages', 'stageApprovalCard', 'toolApprovalCard',
    'return (' + node.declarationList.declarations[0].initializer.getText(ast) + ')')(randomBytes, digest, family('qq-approval:'), card.approvalPages, card.stageApprovalCard, card.toolApprovalCard)
}

const id = process.argv[2]
assert.match(id ?? '', /^[a-f0-9]{16}$/, 'Pass a saved legacy approval ID')
const source = new DatabaseSync('.local-cluster/data/orchestrator.sqlite', { readOnly: true })
let original
try { original = JSON.parse(source.prepare('SELECT value FROM kv WHERE key=?').get('qq-approval:' + id).value) } finally { source.close() }
const content = original.request.content
assert.equal(original.request.kind, 'stage'); assert.equal(typeof content, 'string')
const planMarker = '计划：\n', scopeMarker = '\n执行范围：\n', start = content.indexOf(planMarker) + planMarker.length, split = content.indexOf(scopeMarker, start)
const plan = JSON.parse(content.slice(start, split)), envelope = JSON.parse(content.slice(split + scopeMarker.length))
const base = resolve('.cache/qq-approval-cards'); mkdirSync(base, { recursive: true })

function replay(name, plan, envelope, stage = 'plan') {
  const directory = mkdtempSync(join(base, 'audit-')), store = new Store(join(directory, 'state.sqlite'))
  try {
    const task = { id: crypto.randomUUID(), owner: 'local-owner', title: name, goal: name, project_id: 'audit-project', version: 1,
      stage: stage === 'plan' ? 'awaiting_plan_approval' : 'awaiting_execution_approval', ticket_ids: [], permission_mode: envelope.permission_mode }
    store.cluster.projects.add({ id: task.project_id, name: 'AGENTS', owner: task.owner, created_at: new Date().toISOString() })
    store.cluster.groups.save(task)
    const detail = { task, plan, envelope, work_items: [], native_requests: [] }, cards = [], delivered = new Set()
    const approvals = new QQApprovals(store, { taskGroup: () => detail }, { conversations: { list: () => [] } }, undefined, task.owner,
      (id, _target, text, buttons) => { cards.push({ id, text, buttons }); delivered.add(id) }, id => delivered.has(id))
    const binding = { app_id: 'audit', user: 'isolated', generation: 'audit', at: new Date().toISOString() }
    approvals.reconcile(binding)
    if (cards[0].buttons?.some(button => button.token.startsWith('查看审批 '))) {
      const code = cards[0].id.split(':')[1]
      assert.match(approvals.respond(binding, '允许 ' + code), /尚未完整送达/)
    }
    for (;;) {
      const next = cards.at(-1).buttons?.find(button => button.token.startsWith('查看审批 '))
      if (!next) break
      assert.equal(approvals.respond(binding, next.token), '')
    }
    assert.equal(cards.filter(card => card.buttons?.some(button => button.label === '允许本次')).length, 1)
    assert.ok(cards.every(card => Array.from(card.text).length <= 1800))
    assert.ok(cards.every(card => !/generated_by|thread_id|turn_id|"bindings"/.test(card.text)))
    return { name, cards, pages: cards.length, chars_per_page: cards.map(card => Array.from(card.text).length) }
  } finally { store.close() }
}
const historical = replay('旧审批记录 · 完整计划', plan, envelope)
const short = replay('只读项目排查', undefined, { hash: 'synthetic-scope', runtime: 'agent_profiles', working_directory: resolve('.'),
  tools: ['native-read-only'], network_access: true, external_data: '仅项目源码、测试和本地记录，用于排查现阶段总控调用与去重逻辑', max_workers: 1 }, 'execution')
assert.equal(short.pages, 1)
const evidence = { checked_at: new Date().toISOString(), candidate_compiled_class: candidateMode, real_db_readonly: true, simulated_receipts: true, real_qq_sends: 0, model_calls: 0,
  legacy_full_chars: `〔${original.request.target.project} → ${original.request.target.title}〕\n待处理审批 ${original.id}\n${content}`.length,
  cases: [short, historical], passed: true }
writeFileSync(join(base, candidateMode ? 'candidate-card-audit.json' : 'card-audit.json'), JSON.stringify(evidence, null, 2))
console.log(JSON.stringify({ ...evidence, cases: evidence.cases.map(({ cards, ...item }) => item) }))
