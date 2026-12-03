/** Offline prompt accounting: synthetic inputs only, no model calls, no live-state writes. */
import ts from 'typescript'
import { z } from 'zod'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createCanvas } from '@napi-rs/canvas'
import { clusterHost } from '../tests/fixtures/cluster.ts'
import { attachmentReasoner } from '../src/cluster/attachment-context.ts'
import { attachmentText, attachmentImages } from '../src/cluster/attachments.ts'
import { attachmentBudget, attachmentCost, attachmentRunKey, planAttachmentBatches } from '../src/cluster/attachment-batches.ts'
import { visibleReasoner, VisibleMessageSchema, VISIBLE_OUTPUT_PROTOCOL } from '../src/executor/adapters/visible-output.ts'
import { agentInstructions } from '../src/executor/adapters/agent-instructions.ts'
import * as masterPrompts from '../src/cluster/master-prompts.ts'
import { SKILL_PROTOCOL } from '../src/cluster/skills.ts'
import { VISUAL_PROTOCOL } from '../src/cluster/visual-model.ts'
import { EXECUTION_INSTRUCTIONS } from '../src/executor/adapters/native-session.ts'
import { SINGLE_AGENT_INSTRUCTIONS } from '../src/executor/adapters/single-agent.ts'
import { ClusterSettings } from '../src/cluster/configuration.ts'
const directory = '.cache/prompt-audit-2026-12-03'; mkdirSync(directory, { recursive: true })
const metrics = text => ({ chars: text.length, utf8_bytes: Buffer.byteLength(text) })
const parse = file => ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
function strings(file) { const output = []; const walk = node => { if (ts.isStringLiteralLike(node)) output.push(node.text); ts.forEachChild(node, walk) }; walk(parse(file)); return output }
function variable(file, name) { let value; const walk = node => { if (ts.isVariableDeclaration(node) && node.name.getText() === name && node.initializer && ts.isStringLiteralLike(node.initializer)) value = node.initializer.text; ts.forEachChild(node, walk) }; walk(parse(file)); if (value === undefined) throw Error('Missing literal ' + name); return value }
const fixed = [
  { id: 'visible_protocol', source: 'src/executor/adapters/visible-output.ts', text: VISIBLE_OUTPUT_PROTOCOL },
  { id: 'attachment_protocol', source: 'src/cluster/attachment-context.ts', text: variable('src/cluster/attachment-context.ts', 'protocol') },
  { id: 'previous_attachment_protocol', source: '.cache/input-output-upgrade/baseline/src/cluster/attachment-context.ts', text: variable('.cache/input-output-upgrade/baseline/src/cluster/attachment-context.ts', 'protocol') },
]
for (const [id, file, needle] of [
  ['agy_visible_reminder', 'src/executor/adapters/agy-native.ts', '中间答复使用已约定'],
  ['visible_continue', 'src/executor/adapters/visible-output.ts', '上述消息已发送'],
  ['visible_continue_plain', 'src/executor/adapters/visible-output.ts', '继续原目标，不重跑'],
  ['api_visible_continue', 'src/executor/adapters/provider-reasoner.ts', '该中间消息已发送'],
  ['prelude_continue', 'src/cluster/attachment-context.ts', '前一阶段报告已保存'],
  ['guidance_handoff', 'src/cluster/attachment-context.ts', '已接收引导作为目标'],
  ['manual_read', 'src/cluster/orchestrator.ts', '用户手动继续附件读取'],
  ['handoff_schema_description', 'src/cluster/attachment-context.ts', '批间交接：已有结论'],
]) { const text = strings(file).find(text => text.includes(needle)); if (!text) throw Error('Missing ' + id); fixed.push({ id, source: file, text }) }
const unit = '00000000-0000-4000-8000-000000000001'
const steer = `\n[AGENTS input_id=${unit}; parent_input_id=${unit}]\n独立短答请用emit_user_message明确关联本条input_id；答完本条后继续未完成的原任务。`
fixed.push({ id: 'steer_suffix_uuid36', source: 'src/cluster/steering.ts', text: steer })
{
  let text
  const walk = node => { if (ts.isTemplateExpression(node) && node.getText().includes('附件已保存并进入安全边界')) text = node.head.text + node.templateSpans.map(span => span.literal.text).join(''); ts.forEachChild(node, walk) }
  walk(parse('src/cluster/attachment-context.ts')); if (!text) throw Error('Missing attachment steer notice')
  fixed.push({ id: 'attachment_steer_notice_static', source: 'src/cluster/attachment-context.ts', text })
}
const baseSchema = { type: 'object', additionalProperties: false, properties: { title: { type: 'string' }, reply: { type: 'string' } }, required: ['title', 'reply'] }
const config = { runtime: { path: '', model: '', version: 0, api_key_env: '' }, agent: { id: 'orchestrator', name: '总控', role: 'orchestrator', runtime: 'codex_app_server', version: 0, model: '', enabled: true, description: '', agent_md: '', skills: [], prompts: [] } }
const baseInput = JSON.stringify({ goal: '读取相关资料，保留0与null和来源。', input_id: unit })
const png = createCanvas(8, 8).toBuffer('image/png').toString('base64')
function file(index, text = 'value\n0\nnull', kind = 'text') {
  return { id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`, name: kind === 'text' ? `source-${index}.csv` : `image-${index}.png`, kind, media_type: kind === 'text' ? 'text/plain' : 'image/png', bytes: kind === 'text' ? Buffer.byteLength(text) : Buffer.from(png, 'base64').length, sha256: 'a'.repeat(64), created_at: '2026-12-03T00:00:00.000Z', data: kind === 'text' ? Buffer.from(text).toString('base64') : png, ...(kind === 'text' ? { text } : {}) }
}
function seed(store, files, scope) { for (const f of files) { const { data, text, pages, ...ref } = f; store.db.prepare('INSERT INTO cluster_attachment (id,owner,group_id,value,data,text,pages) VALUES (?,?,?,?,?,?,?)').run(f.id, 'local-owner', scope, JSON.stringify(ref), Buffer.from(data, 'base64'), text ?? null, pages ? JSON.stringify(pages) : null) } }
const scenarios = []
async function scenario(name, files, options = {}) {
  const h = clusterHost(), scope = crypto.randomUUID(), turn = crypto.randomUUID(), calls = [], selected = options.archiveOnly || options.manual ? [] : files
  seed(h.store, files, scope)
  if (options.manual) h.store.set(attachmentRunKey(scope, turn), { id: turn, input_id: turn, scope, owner: 'local-owner', saved: files.length, budget: attachmentBudget(), goal: '读取相关资料，保留0与null和来源。', state: 'active', failures: [], updated_at: '2026-12-03T00:00:00.000Z', batches: planAttachmentBatches(files).batches.map((batch, i) => ({ id: `${turn}:${i + 1}`, files: batch.map(file => ({ id: file.id })), state: 'pending', attempts: 0 })) })
  const adapter = { run: async (_role, input, schema, _signal, configuration) => {
    const parsed = JSON.parse(input), attachments = configuration.attachments ?? [], cost = attachmentCost(attachments)
    const blocks = Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, metrics(JSON.stringify(value))]))
    const protocol = configuration.context_protocol ?? '', serializedSchema = JSON.stringify(schema), text = attachmentText(input, attachments)
    calls.push({ call: calls.length + 1, input: metrics(input), protocol: metrics(protocol), schema: metrics(serializedSchema), attachment_text_delta: metrics(text.slice(input.length)), known_text_subtotal: metrics(protocol + input + serializedSchema + text.slice(input.length)), images: attachmentImages(attachments).length, attachment_encoded_budget: cost, fields: blocks })
    let response = options.manual ? { summary: 'done' } : { title: 'measured', reply: 'done' }
    if (options.list && calls.length <= options.list) response = { action: 'list_attachments', offset: ((calls.length - 1) % 5) * 20 }
    else if (options.compare && calls.length === 1) response = { action: 'read_attachments', attachment_ids: files.map(file => file.id), selections: files.map(file => ({ attachment_id: file.id, pages: [3] })) }
    else if (parsed.attachment_capability?.pending_count && !options.archiveOnly && !options.compare) response = { action: 'continue_attachments' }
    const output = schema.properties?.attachment_notes ? { response, attachment_notes: attachments.map(file => ({ attachment_id: file.id, summary: options.noteSize ? '摘'.repeat(options.noteSize) : '0为实测，null为未测；保留来源。' })), ...(options.handoff ? { attachment_handoff: '交'.repeat(options.handoff) } : {}) } : response
    return { output, thread_id: 'synthetic', turn_id: 'synthetic' }
  } }
  try {
    const wrapped = attachmentReasoner(h.store, scope, 'local-owner', turn, adapter)
    const input = options.manual ? JSON.stringify({ goal: '读取相关资料，保留0与null和来源。', instruction: fixed.find(item => item.id === 'manual_read').text }) : baseInput
    const schema = options.manual ? z.toJSONSchema(z.object({ summary: z.string().max(8000) }).strict()) : baseSchema
    await visibleReasoner(wrapped).run('orchestrator', input, schema, new AbortController().signal, { ...config, attachments: selected, attachment_limits: options.limits, ...(options.visible !== false ? { context_protocol: VISIBLE_OUTPUT_PROTOCOL, visible_output: { input_id: unit, emit() {} } } : {}) })
    scenarios.push({ name, synthetic: true, call_count: calls.length, calls })
  } finally { h.close() }
}
await scenario('pure_text_no_archive', [])
await scenario('pure_text_no_visible_contract', [], { visible: false })
await scenario('one_small_csv', [file(0)])
await scenario('twenty_small_csv_one_batch', Array.from({ length: 20 }, (_, i) => file(i)))
const history = Array.from({ length: 100 }, (_, i) => ({ ...file(i), observation: { summary: '摘'.repeat(1000), turn_id: unit } }))
await scenario('pure_text_with_100_archived_files', history, { archiveOnly: true })
await scenario('eight_list_queries_100_archived_files', history, { archiveOnly: true, list: 8 })
await scenario('four_256KiB_text_files_default_batches', Array.from({ length: 4 }, (_, i) => file(i, 'x'.repeat(256 * 1024))), { handoff: 3000, noteSize: 1000 })
await scenario('thirty_three_small_images', Array.from({ length: 33 }, (_, i) => file(i, '', 'image')), { handoff: 3000 })
const pdfs = Array.from({ length: 2 }, (_, i) => ({ ...file(i), name: `source-${i}.pdf`, kind: 'pdf', media_type: 'application/pdf', page_count: 20, text: undefined, pages: Array.from({ length: 20 }, (_, p) => ({ page: p + 1, data: png, text: `source-${i} page ${p + 1} zero=0 null=null` })) }))
await scenario('two_pdfs_forty_page_images', pdfs, { handoff: 3000 })
await scenario('compare_two_pdfs_page3_only', pdfs, { compare: true })
await scenario('manual_attachment_read_contract', [file(0)], { visible: false, manual: true })
const completeMessages = []
for (const count of [1, 10, 63]) completeMessages.push({ count, uuid_ids: metrics(JSON.stringify(Array.from({ length: count }, (_, i) => ({ id: 'message-' + i, input_id: unit })))), schema_max_ids: metrics(JSON.stringify(Array.from({ length: count }, () => ({ id: 'm'.repeat(120), input_id: 'i'.repeat(200) })))) })
const hostScenarios = []
async function hostSample(label, factory, instructions, count = 0) {
  const calls = [], h = factory({ run: async (role, input, schema, _signal, configuration) => {
    const agent = instructions(role, configuration), protocol = configuration.context_protocol ?? '', jsonSchema = JSON.stringify(schema), appended = attachmentText(input, configuration.attachments)
    calls.push({ input: metrics(input), agent_instructions: metrics(agent), context_protocol: metrics(protocol), schema: metrics(jsonSchema), known_text_subtotal: metrics(agent + protocol + jsonSchema + appended) })
    return { thread_id: 'sample', turn_id: 'sample', output: { response: { title: 'sample', reply: 'done' }, ...(schema.properties?.attachment_notes ? { attachment_notes: [] } : {}) } }
  } })
  try { const ids = []; for (let i = 0; i < count; i++) ids.push((await h.store.cluster.attachments.save({ name: `source-${i}.csv`, data: Buffer.from('value\n0\nnull').toString('base64') }, 'local-owner')).id); const page = h.orchestrator.conversations.start({ text: '你好', ...(ids.length ? { attachment_ids: ids } : {}) }, { actor: 'local-owner', idempotency_key: crypto.randomUUID() }); for (let i = 0; i < 100; i++) { if (h.orchestrator.conversations.page(page.conversation.id, 'local-owner').messages[0]?.state === 'replied') break; await new Promise(resolve => setTimeout(resolve, 5)) } if (!calls.length) throw Error('Host sample missing'); hostScenarios.push({ label, calls }) } finally { h.close() }
}
await hostSample('current_default_host_fresh_text', clusterHost, agentInstructions)
await hostSample('current_default_host_one_csv', clusterHost, agentInstructions, 1)
await hostSample('current_default_host_eight_csv', clusterHost, agentInstructions, 8)
const baselineFile = '../.cache/input-output-upgrade/baseline/tests/fixtures/cluster.ts'
if (existsSync(new URL(baselineFile, import.meta.url))) {
  const baseline = await import(baselineFile), oldInstructions = await import('../.cache/input-output-upgrade/baseline/src/executor/adapters/agent-instructions.ts')
  await hostSample('before_this_upgrade_default_host_fresh_text', baseline.clusterHost, oldInstructions.agentInstructions)
  await hostSample('before_this_upgrade_default_host_one_csv', baseline.clusterHost, oldInstructions.agentInstructions, 1)
  await hostSample('before_this_upgrade_default_host_eight_csv', baseline.clusterHost, oldInstructions.agentInstructions, 8)
}
const liveProfiles = []
const dbPath = '.local-cluster/data/orchestrator.sqlite'
if (existsSync(dbPath)) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const store = { db, get: key => { const row = db.prepare('SELECT value FROM kv WHERE key=?').get(key); return row ? JSON.parse(row.value) : undefined } }
    const settings = new ClusterSettings(store), saved = settings.read()
    for (const profile of settings.agents()) {
      const agent = settings.resolveAgentSkills(profile), runtime = saved.runtimes[agent.runtime] ?? { model: '' }
      liveProfiles.push({ id: agent.id, role: agent.role, runtime: agent.runtime, skill_count: agent.skills.length, inline_skill_count: profile.skills.length, selected_skill_count: profile.skill_ids?.length ?? 0, prompt_count: agent.prompts.length,
        base_without_selected_skills: metrics(agentInstructions(profile.role, { agent: profile, runtime })), base_instructions: metrics(agentInstructions(agent.role, { agent, runtime })) })
    }
  } finally { db.close() }
}
const untouched = ['src/cluster/master-prompts.ts', 'src/cluster/agent-defaults.ts', 'src/executor/adapters/agent-instructions.ts'].map(file => ({ file, unchanged_from_baseline: readFileSync(file, 'utf8') === readFileSync('.cache/input-output-upgrade/baseline/' + file, 'utf8') }))
const inheritedConstants = Object.entries({ ...masterPrompts, SKILL_PROTOCOL, VISUAL_PROTOCOL, EXECUTION_INSTRUCTIONS, SINGLE_AGENT_INSTRUCTIONS }).filter(([, value]) => typeof value === 'string').map(([name, value]) => ({ name, ...metrics(value) }))
const result = { measured_at: new Date().toISOString(), unit: 'JavaScript UTF-16 code units; utf8_bytes separately; these are not model tokens', real_model_calls: 0, live_db_read_only: true, fixed: fixed.map(entry => ({ ...entry, ...metrics(entry.text) })), visible_schema: metrics(JSON.stringify(z.toJSONSchema(VisibleMessageSchema))), scenarios, hostScenarios, completeMessages, liveProfiles, untouched, inheritedConstants }
writeFileSync(directory + '/measurements.json', JSON.stringify(result, null, 2))
writeFileSync(directory + '/fixed-prompts.md', '# 本轮提示词原文与计数\n\n' + result.fixed.map(entry => `## ${entry.id}\n\n来源：\`${entry.source}\`。${entry.chars} 字符，${entry.utf8_bytes} UTF-8 bytes。\n\n\`\`\`text\n${entry.text}\n\`\`\`\n`).join('\n'))
console.log(JSON.stringify({ directory, fixed: result.fixed.map(({ id, chars }) => ({ id, chars })), visible_schema: result.visible_schema, scenarios: scenarios.map(({ name, call_count, calls }) => ({ name, call_count, text_chars_each_call: calls.map(call => call.known_text_subtotal.chars), images_each_call: calls.map(call => call.images) })), hostScenarios, liveProfiles, untouched }, null, 2))
