/** Patch only executable discovery and its editor into the latest deployed app. */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { releaseTree, sealReleaseCandidate } from './release-candidate.mjs'

const app = resolve('.local-cluster/app'), build = resolve('.cache/codex-discovery-build/app')
const directory = resolve('.cache/input-output-upgrade/codex-discovery'), candidate = join(directory, 'app')
assert.ok(!existsSync(candidate), 'Candidate exists; recreate from the current live app in a fresh directory')
const source = releaseTree(app)
function region(text) {
  const marker = '//#region src/cluster/runtime-entry.ts\n', start = text.indexOf(marker)
  assert.ok(start >= 0 && text.indexOf(marker, start + 1) < 0)
  const end = text.indexOf('\n//#endregion', start); assert.ok(end > start)
  return text.slice(start, end + '\n//#endregion'.length)
}
function statement(text, name) {
  const file = ts.createSourceFile('bundle.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const matches = file.statements.filter(node => ts.isFunctionDeclaration(node) ? node.name?.text === name
    : ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => declaration.name.getText(file) === name))
  assert.equal(matches.length, 1, name)
  return matches[0].getText(file)
}
function replace(text, before, after) { assert.equal(text.split(before).length, 2); return text.replace(before, () => after) }
const host = readFileSync(join(app, 'local-host.js'), 'utf8'), freshHost = readFileSync(join(build, 'local-host.js'), 'utf8')
const oldEntry = region(host), newEntry = region(freshHost)
assert.ok(newEntry.includes('function installedCodex()') && newEntry.includes('const cache ='))
const patchedHost = replace(host, oldEntry, newEntry)
assert.equal(replace(patchedHost, newEntry, oldEntry), host)
const ui = readFileSync(join(app, 'local-ui.js'), 'utf8'), freshUi = readFileSync(join(build, 'local-ui.js'), 'utf8')
let patchedUi = ui
const replacements = ['ENTRY_NAMES', 'RuntimeEditor'].map(name => [statement(ui, name), statement(freshUi, name)])
for (const [before, after] of replacements) patchedUi = replace(patchedUi, before, after)
let reverse = patchedUi
for (const [before, after] of [...replacements].reverse()) reverse = replace(reverse, after, before)
assert.equal(reverse, ui, 'Changes outside the entry labels and runtime editor')
for (const [name, text] of Object.entries({ 'local-host.js': patchedHost, 'local-ui.js': patchedUi })) {
  assert.equal(ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS).parseDiagnostics.length, 0)
}
mkdirSync(candidate, { recursive: true }); cpSync(app, candidate, { recursive: true })
writeFileSync(join(candidate, 'local-host.js'), patchedHost); writeFileSync(join(candidate, 'local-ui.js'), patchedUi)
const release = sealReleaseCandidate(app, candidate, source)
const changed = Object.keys(release.candidate).filter(name => release.candidate[name] !== source[name]).sort()
assert.deepEqual(changed, ['local-host.js', 'local-ui.js'])
const evidence = { at: new Date().toISOString(), candidate, changed, preserved_files: Object.keys(source).length - changed.length,
  scope: ['runtime-entry', 'ENTRY_NAMES', 'RuntimeEditor'], outside_scope_unchanged: true }
writeFileSync(join(directory, 'prepared.json'), JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence))
