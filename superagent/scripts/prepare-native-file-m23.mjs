/** Seal M2+M3 from the current live baseline and an independently accepted compiled build. */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { releaseTree, sealReleaseCandidate } from './release-candidate.mjs'
const app = resolve('.local-cluster/app'), build = resolve('.cache/native-file-m23-build/app')
const directory = resolve('.cache/input-output-upgrade/native-file-m23'), candidate = join(directory, 'app')
assert.ok(!existsSync(candidate), 'Candidate exists; inspect it rather than silently resealing an old candidate')
const source = releaseTree(app), compiled = releaseTree(build)
const accepted = JSON.parse(readFileSync('.cache/native-file-m23-http/result.json', 'utf8'))
assert.ok(accepted.passed && accepted.schema === 15 && accepted.frontend_sha256 === compiled['local-ui.js'])
assert.ok(compiled['document-worker.js'], 'Document worker missing')
const tests = JSON.parse(readFileSync('.cache/native-file-m23-regression.json', 'utf8'))
assert.ok(tests.numFailedTests === 0 && tests.numPassedTests > 400, 'Joint regression has not passed')
mkdirSync(candidate, { recursive: true }); cpSync(app, candidate, { recursive: true }); cpSync(build, candidate, { recursive: true })
const release = sealReleaseCandidate(app, candidate, source)
const changed = Object.keys(release.candidate).filter(name => source[name] !== release.candidate[name])
writeFileSync(join(directory, 'prepared.json'), JSON.stringify({ at: new Date().toISOString(), candidate, build, compiled, changed,
  preserved: Object.keys(source).filter(name => source[name] === release.candidate[name]).length, schema: 15, milestones: ['M2', 'M3'] }, null, 2))
console.log(JSON.stringify({ candidate, changed_files: changed.length, schema: 15, milestones: ['M2', 'M3'] }))
