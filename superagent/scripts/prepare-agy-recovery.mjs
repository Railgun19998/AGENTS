/** Reapply only the three lost AGY modules to the latest live app, retaining every other deployed change. */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import ts from 'typescript'
import { releaseTree, sealReleaseCandidate } from './release-candidate.mjs'

const app = resolve('.local-cluster/app'), build = resolve(process.argv[2] ?? '.cache/agy-recovery-build/app')
const directory = resolve('.cache/input-output-upgrade/agy-recovery'), candidate = join(directory, 'app')
assert.ok(!existsSync(candidate), 'Candidate already exists; inspect it and use a new build rather than relabelling an old candidate')
const source = releaseTree(app)
const host = readFileSync(join(app, 'local-host.js'), 'utf8'), fresh = readFileSync(join(build, 'local-host.js'), 'utf8')
const chunk = /from "\.\/(dsh-reasoner-[^"/]+\.js)"/.exec(host)?.[1]
const freshChunk = /from "\.\/(dsh-reasoner-[^"/]+\.js)"/.exec(fresh)?.[1]
assert.ok(chunk && freshChunk, 'Missing shared adapter chunk')
function region(text, name) {
  const marker = `//#region src/executor/adapters/${name}.ts\n`, start = text.indexOf(marker)
  assert.ok(start >= 0 && text.indexOf(marker, start + 1) < 0, `Expected one ${name} module`)
  const boundary = text.indexOf('\n//#endregion', start)
  assert.ok(boundary > start, `Missing ${name} boundary`)
  return text.slice(start, boundary + '\n//#endregion'.length)
}
let patchedHost = host
for (const name of ['agy-native', 'agy-reasoner']) patchedHost = patchedHost.replace(region(host, name), () => region(fresh, name))
const shared = readFileSync(join(app, chunk), 'utf8'), freshShared = readFileSync(join(build, freshChunk), 'utf8')
const patchedShared = shared.replace(region(shared, 'visible-output'), () => region(freshShared, 'visible-output'))
// Prove scope in both directions; all imports, planning, history and verification changes stay byte-for-byte intact.
let reversed = patchedHost
for (const name of ['agy-native', 'agy-reasoner']) reversed = reversed.replace(region(reversed, name), () => region(host, name))
assert.equal(reversed, host)
assert.equal(patchedShared.replace(region(patchedShared, 'visible-output'), () => region(shared, 'visible-output')), shared)
assert.ok(patchedHost.includes('function guidedOutput') && patchedHost.includes('invalid --json-schema:'))
assert.ok(region(patchedHost, 'agy-reasoner').includes('HOST_ACTION_TEXT_INSTRUCTIONS'), 'Retain newer planning permission instructions')
assert.ok(region(patchedShared, 'visible-output').includes('objectEnvelope') && region(patchedShared, 'visible-output').includes('antigravity_cli'))
for (const [name, code] of [['local-host.js', patchedHost], [chunk, patchedShared]])
  assert.equal(ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true).parseDiagnostics.length, 0, `${name} syntax`)
mkdirSync(candidate, { recursive: true }); cpSync(app, candidate, { recursive: true })
writeFileSync(join(candidate, 'local-host.js'), patchedHost); writeFileSync(join(candidate, chunk), patchedShared)
const release = sealReleaseCandidate(app, candidate, source)
const changed = Object.keys(release.candidate).filter(name => release.candidate[name] !== source[name])
assert.deepEqual(changed.sort(), ['local-host.js', chunk].sort())
const evidence = { at: new Date().toISOString(), candidate, changed, preserved_files: Object.keys(source).length - changed.length,
  modules: ['agy-native', 'agy-reasoner', 'visible-output'], outside_modules_unchanged: true, source_manifest: join(directory, 'release.json') }
writeFileSync(join(directory, 'prepared.json'), JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence))
