/** Create M1 from the live baseline and the previously accepted, immutable compiled build. */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { releaseTree, sealReleaseCandidate } from './release-candidate.mjs'

const app = resolve('.local-cluster/app'), build = resolve('.cache/native-file-m1-build/app')
const directory = resolve('.cache/input-output-upgrade/native-file-m1'), candidate = join(directory, 'app')
assert.ok(!existsSync(candidate), 'Candidate already exists; inspect the saved release before creating another')
const source = releaseTree(app), accepted = JSON.parse(readFileSync('.cache/native-file-m1-http/result.json', 'utf8'))
const compiled = releaseTree(build)
assert.ok(accepted.passed && accepted.schema === 15 && accepted.frontend_sha256 === compiled['local-ui.js'], 'M1 accepted build mismatch')
const marker = '//#region src/cluster/master-prompts.ts\n'
function moduleText(text) {
  const start = text.indexOf(marker), end = text.indexOf('\n//#endregion', start)
  assert.ok(start >= 0 && end > start && text.indexOf(marker, start + 1) < 0)
  return text.slice(start, end + '\n//#endregion'.length)
}
const liveShared = /from "\.\/(dsh-reasoner-[^"/]+\.js)"/.exec(readFileSync(join(app, 'local-host.js'), 'utf8'))?.[1]
assert.ok(liveShared)
const prompts = moduleText(readFileSync(join(app, liveShared), 'utf8'))
mkdirSync(candidate, { recursive: true }); cpSync(app, candidate, { recursive: true }); cpSync(build, candidate, { recursive: true })
const preserved = []
for (const name of readdirSync(build).filter(name => name.endsWith('.js') && name !== 'local-ui.js' && !name.startsWith('visual-'))) {
  const text = readFileSync(join(build, name), 'utf8')
  assert.ok(!text.includes('input_files:') && !text.includes('write_paths:'), 'M2 source leaked into M1')
  if (!text.includes(marker)) continue
  writeFileSync(join(candidate, name), text.replace(moduleText(text), () => prompts)); preserved.push(name)
}
assert.ok(preserved.length, 'Deployed prompt preservation did not run')
const release = sealReleaseCandidate(app, candidate, source)
const changed = Object.keys(release.candidate).filter(name => source[name] !== release.candidate[name])
const evidence = { at: new Date().toISOString(), candidate, accepted_build: build, compiled,
  changed, preserved_files: Object.keys(source).filter(name => source[name] === release.candidate[name]).length,
  preserved_deployed_modules: ['src/cluster/master-prompts.ts'], prompt_bundles: preserved, excludes_m2: true }
writeFileSync(join(directory, 'prepared.json'), JSON.stringify(evidence, null, 2))
console.log(JSON.stringify({ candidate, changed_files: changed.length, preserved_files: evidence.preserved_files, excludes_m2: true }))
