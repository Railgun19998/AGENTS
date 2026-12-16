/** Apply only the tested account-cache methods and UI to the current deployed app. */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import ts from 'typescript'
import { releaseTree, sealReleaseCandidate } from './release-candidate.mjs'

const app = resolve('.local-cluster/app'), base = resolve('.cache/runtime-account-cache-20261212')
const build = join(base, 'build/app'), directory = resolve('.cache/input-output-upgrade/runtime-account-cache'), candidate = join(directory, 'app')
assert.ok(!existsSync(candidate), 'Candidate exists; use a new candidate rather than resealing it')
const source = releaseTree(app), inputs = JSON.parse(readFileSync(join(base, 'changes.json'), 'utf8'))
for (const input of inputs.files.filter(input => /[/\\](src|tests)[/\\]/.test(input.path)))
  assert.equal(createHash('sha256').update(readFileSync(input.path)).digest('hex'), input.after.sha256, `Tested input changed: ${input.path}`)
const parse = text => ts.createSourceFile('bundle.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
function statement(text, name) {
  const file = parse(text), matches = file.statements.filter(node => ts.isFunctionDeclaration(node) ? node.name?.text === name
    : ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => declaration.name.getText(file) === name))
  assert.equal(matches.length, 1, name); return matches[0]
}
function find(node, predicate) {
  const matches = []
  function visit(current) { if (predicate(current)) matches.push(current); ts.forEachChild(current, visit) }
  visit(node); assert.equal(matches.length, 1); return matches[0]
}
function replace(text, before, after) { assert.equal(text.split(before).length, 2); return text.replace(before, () => after) }
function accountMethod(text) {
  return find(statement(text, 'ClusterSettings'), node => ts.isMethodDeclaration(node) && node.name.getText() === 'account').getText()
}
function region(text, path) {
  const marker = `//#region ${path}\n`, start = text.indexOf(marker)
  assert.ok(start >= 0 && text.indexOf(marker, start + 1) < 0)
  const end = text.indexOf('\n//#endregion', start); assert.ok(end > start)
  return text.slice(start, end + '\n//#endregion'.length)
}
const host = readFileSync(join(app, 'local-host.js'), 'utf8'), freshHost = readFileSync(join(build, 'local-host.js'), 'utf8')
const oldMethod = accountMethod(host), newMethod = accountMethod(freshHost), snapshot = statement(freshHost, 'accountSnapshots').getText()
assert.ok(!host.includes('const accountSnapshots ='))
const catalog = statement(host, 'catalogSnapshots').getText()
let patchedHost = replace(host, oldMethod, newMethod)
patchedHost = replace(patchedHost, catalog, `${catalog}\n${snapshot}`)
assert.equal(replace(replace(patchedHost, `${catalog}\n${snapshot}`, catalog), newMethod, oldMethod), host)

const ui = readFileSync(join(app, 'local-ui.js'), 'utf8'), freshUi = readFileSync(join(build, 'local-ui.js'), 'utf8')
const helpers = region(freshUi, 'src/client/runtime-account-cache.ts')
for (const name of ['memory', 'storageKey', 'readRuntimeAccount', 'saveRuntimeAccount']) {
  assert.ok(!parse(ui).statements.some(node => ts.isFunctionDeclaration(node) ? node.name?.text === name
    : ts.isVariableStatement(node) && node.declarationList.declarations.some(declaration => declaration.name.getText() === name)), `UI name collision: ${name}`)
}
const oldEditor = statement(ui, 'RuntimeEditor'), newEditor = statement(freshUi, 'RuntimeEditor')
const desktop = find(oldEditor, node => ts.isVariableStatement(node) && node.declarationList.declarations.some(d => d.name.getText() === 'desktopCodex')).getText()
const scope = find(newEditor, node => ts.isVariableStatement(node) && node.declarationList.declarations.some(d => d.name.getText() === 'accountScope')).getText()
const accountCall = node => ts.isCallExpression(node) && node.arguments[0]?.getText() === 'RuntimeAccountInfo'
const oldCall = find(oldEditor, accountCall), newCall = find(newEditor, accountCall)
assert.equal(oldCall.expression.getText(), newCall.expression.getText(), 'JSX helper binding changed')
const patchedEditor = replace(replace(oldEditor.getText(), desktop, `${desktop}\n\t${scope}`), oldCall.getText(), newCall.getText())
const printer = ts.createPrinter({ removeComments: true })
assert.equal(printer.printFile(parse(patchedEditor)), printer.printFile(parse(newEditor.getText())), 'Editor changes outside account scope')
const oldInfo = statement(ui, 'RuntimeAccountInfo').getText(), newInfo = statement(freshUi, 'RuntimeAccountInfo').getText()
let patchedUi = replace(ui, oldEditor.getText(), patchedEditor)
patchedUi = replace(patchedUi, oldInfo, `${helpers}\n${newInfo}`)
assert.equal(replace(replace(patchedUi, `${helpers}\n${newInfo}`, oldInfo), patchedEditor, oldEditor.getText()), ui)
for (const [name, text] of Object.entries({ 'local-host.js': patchedHost, 'local-ui.js': patchedUi }))
  assert.equal(parse(text).parseDiagnostics.length, 0, `Invalid candidate: ${name}`)

mkdirSync(candidate, { recursive: true }); cpSync(app, candidate, { recursive: true })
writeFileSync(join(candidate, 'local-host.js'), patchedHost); writeFileSync(join(candidate, 'local-ui.js'), patchedUi)
const release = sealReleaseCandidate(app, candidate, source)
const changed = Object.keys(release.candidate).filter(name => release.candidate[name] !== source[name]).sort()
assert.deepEqual(changed, ['local-host.js', 'local-ui.js'])
const evidence = { at: new Date().toISOString(), candidate, changed, preserved_files: Object.keys(source).length - changed.length,
  scope: ['ClusterSettings.account', 'accountSnapshots', 'RuntimeEditor account scope', 'RuntimeAccountInfo', 'runtime-account-cache helpers'], outside_scope_unchanged: true }
writeFileSync(join(directory, 'prepared.json'), JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence))
