/** Change only the compiled QQ C2C keyboard permission in the current live bundle. */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { releaseTree, sealReleaseCandidate } from './release-candidate.mjs'

const app = resolve('.local-cluster/app'), build = resolve(process.argv[2] ?? '.cache/qq-button-permission-build/app')
const directory = resolve('.cache/input-output-upgrade/qq-button-permission'), candidate = join(directory, 'app')
assert.ok(!existsSync(candidate), 'Candidate exists; use a fresh candidate rather than relabelling an old one')
const source = releaseTree(app)
const host = readFileSync(join(app, 'local-host.js'), 'utf8'), fresh = readFileSync(join(build, 'local-host.js'), 'utf8')
function region(text) {
  const marker = '//#region src/cluster/qq-bot.ts\n', start = text.indexOf(marker)
  assert.ok(start >= 0 && text.indexOf(marker, start + 1) < 0, 'Expected one compiled QQ bot module')
  const end = text.indexOf('\n//#endregion', start)
  assert.ok(end > start, 'QQ bot module boundary missing')
  return text.slice(start, end + '\n//#endregion'.length)
}
const original = region(host), updated = region(fresh)
const oldPermission = 'permission: {\n\t\t\t\t\ttype: 0,\n\t\t\t\t\tspecify_user_ids: [user]\n\t\t\t\t}'
const newPermission = 'permission: { type: 2 }'
assert.equal(original.split(oldPermission).length, 2, 'Expected exactly one old C2C permission block')
assert.equal(updated, original.replace(oldPermission, newPermission), 'Unexpected QQ changes beyond button permission')
const patched = host.replace(original, () => updated)
assert.equal(patched.replace(updated, () => original), host, 'Changes outside QQ bot module')
mkdirSync(candidate, { recursive: true }); cpSync(app, candidate, { recursive: true })
writeFileSync(join(candidate, 'local-host.js'), patched)
const release = sealReleaseCandidate(app, candidate, source)
const changed = Object.keys(release.candidate).filter(name => release.candidate[name] !== source[name])
assert.deepEqual(changed, ['local-host.js'])
const evidence = { at: new Date().toISOString(), candidate, changed, preserved_files: Object.keys(source).length - 1,
  only_c2c_button_permission_changed: true, backend_identity_and_approval_checks_unchanged: true }
writeFileSync(join(directory, 'prepared.json'), JSON.stringify(evidence, null, 2))
console.log(JSON.stringify(evidence))
