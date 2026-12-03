/** Patch the latest deployed app without replacing unrelated runtime or frontend changes. */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { releaseTree, sealReleaseCandidate } from './release-candidate.mjs'

const app = resolve('.local-cluster/app'), build = resolve(process.argv[2] ?? '.cache/planning-files-build/app')
const directory = resolve('.cache/input-output-upgrade/planning-files'), candidate = join(directory, 'app')
assert.ok(!existsSync(candidate), 'Candidate already exists; inspect it and recreate from a current baseline in a new directory')
const source = releaseTree(app)
const original = readFileSync(join(app, 'local-host.js'), 'utf8'), fresh = readFileSync(join(build, 'local-host.js'), 'utf8')
const chunk = /from "\.\/(dsh-reasoner-[^"/]+\.js)"/.exec(original)?.[1]
const freshChunk = /from "\.\/(dsh-reasoner-[^"/]+\.js)"/.exec(fresh)?.[1]
assert.ok(chunk && freshChunk)
const shared = readFileSync(join(app, chunk), 'utf8'), freshShared = readFileSync(join(build, freshChunk), 'utf8')
function region(text, path) {
  const marker = `//#region src/cluster/${path}.ts\n`, start = text.indexOf(marker)
  assert.ok(start >= 0 && text.indexOf(marker, start + 1) < 0, `Expected one ${path} module`)
  const end = text.indexOf('\n//#endregion', start)
  assert.ok(end > start, `Missing ${path} boundary`)
  return text.slice(start, end + '\n//#endregion'.length)
}
function once(text, before, after, label) {
  assert.equal(text.split(before).length, 2, `Expected one ${label}`)
  return text.replace(before, () => after)
}
const hostChanges = [
  ['probe = new PlanningProbe(directory, planningLive, signal, secrets);', `probe = new PlanningProbe(directory, planningLive, signal, secrets, (file) => this.store.atomic(() => {
                    planningLive();
                    return this.store.cluster.attachments.importProject(file, group.id, group.owner);
                }));`, 'snapshot import'],
  ['const value = probe.execute(result.output);', 'const value = await probe.execute(result.output);', 'async probe'],
  ['"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx"', '"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",\n\t\t\t\t\t\t"application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx"', 'QQ MIME'],
  ['附件格式暂不支持自动解析。支持 PDF、DOCX、XLSX、图片、文本、代码及 CSV；旧版 DOC/XLS 请先转换。', '附件格式暂不支持自动解析。支持 PDF、DOCX、XLSX、PPTX、图片、文本、代码及 CSV；旧版 DOC/XLS/PPT 请先转换。', 'QQ file hint'],
  ['支持 1–16000 字的文字消息及图片、PDF、DOCX、XLSX、文本、代码、CSV 附件。', '支持 1–16000 字的文字消息及图片、PDF、DOCX、XLSX、PPTX、文本、代码、CSV 附件。', 'QQ input hint'],
]
let host = original
for (const [before, after, label] of hostChanges) host = once(host, before, after, label)
let reverseHost = host
for (const [before, after, label] of [...hostChanges].reverse()) reverseHost = once(reverseHost, after, before, label + ' reverse')
assert.equal(reverseHost, original, 'Unexpected host changes')

let patchedShared = shared
const modules = ['attachment-model', 'office-input', 'pdf-input', 'attachments']
for (const name of modules) patchedShared = once(patchedShared, region(shared, name), region(freshShared, name), name)
const addedInput = region(freshShared, 'attachment-input') + '\n'
patchedShared = once(patchedShared, region(freshShared, 'attachments'), addedInput + region(freshShared, 'attachments'), 'common converter')
const exports = `\nexport { attachmentUtf8 as planningAttachmentUtf8, prepareAttachment as planningPrepareAttachment, structuredInput as planningStructuredInput,
    MAX_ATTACHMENT_BYTES as planningAttachmentBytes, MAX_TEXT_BYTES as planningTextBytes, ClusterError as planningClusterError };\n`
patchedShared += exports
let reversed = patchedShared.slice(0, -exports.length)
reversed = once(reversed, addedInput, '', 'common converter reverse')
for (const name of [...modules].reverse()) reversed = once(reversed, region(freshShared, name), region(shared, name), name + ' reverse')
assert.equal(reversed, shared, 'Unexpected shared runtime changes')

let probe = ts.transpileModule(readFileSync('src/cluster/planning-probe.ts', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext },
}).outputText
probe = once(probe, "import { attachmentUtf8, prepareAttachment, structuredInput } from './attachment-input.ts';",
  `import { planningAttachmentUtf8 as attachmentUtf8, planningPrepareAttachment as prepareAttachment, planningStructuredInput as structuredInput } from './${chunk}';`, 'probe converter import')
probe = once(probe, "import { MAX_ATTACHMENT_BYTES, MAX_TEXT_BYTES } from './attachment-model.ts';",
  `import { planningAttachmentBytes as MAX_ATTACHMENT_BYTES, planningTextBytes as MAX_TEXT_BYTES } from './${chunk}';`, 'probe constants import')
probe = once(probe, "import { ClusterError } from './model.ts';", `import { planningClusterError as ClusterError } from './${chunk}';`, 'probe error import')
assert.ok(!/from ['"][^'"\n]+\.ts['"]/.test(probe))
const ui = readFileSync(join(app, 'local-ui.js'), 'utf8')
const patchedUi = once(ui, '.pdf,.docx,.xlsx,.png,.jpg', '.pdf,.docx,.xlsx,.pptx,.png,.jpg', 'PPTX picker')
assert.equal(once(patchedUi, '.pdf,.docx,.xlsx,.pptx,.png,.jpg', '.pdf,.docx,.xlsx,.png,.jpg', 'picker reverse'), ui)
const changes = { 'local-host.js': host, [chunk]: patchedShared, 'planning-probe.js': probe, 'local-ui.js': patchedUi }
for (const [name, text] of Object.entries(changes)) assert.equal(ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS).parseDiagnostics.length, 0, name + ' syntax')
mkdirSync(candidate, { recursive: true }); cpSync(app, candidate, { recursive: true })
for (const [name, text] of Object.entries(changes)) writeFileSync(join(candidate, name), text)
const release = sealReleaseCandidate(app, candidate, source)
const changed = Object.keys(release.candidate).filter(name => release.candidate[name] !== source[name]).sort()
assert.deepEqual(changed, Object.keys(changes).sort())
const evidence = { at: new Date().toISOString(), candidate, changed, preserved_files: Object.keys(source).length - changed.length,
  host_changes: hostChanges.map(change => change[2]), shared_modules: [...modules, 'attachment-input'], outside_scope_unchanged: true,
  source_manifest: join(directory, 'release.json') }
writeFileSync(join(directory, 'prepared.json'), JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence))
