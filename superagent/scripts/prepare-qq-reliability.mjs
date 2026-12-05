/** Preserve the current release; replace only reviewed QQ modules and the new queue's label. */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { releaseTree, sealReleaseCandidate } from './release-candidate.mjs'

const app = resolve('.local-cluster/app'), build = resolve(process.argv[2] ?? '.cache/qq-reliability-2026-12-04/build/app')
const baseline = resolve(process.argv[3] ?? '.cache/qq-reliability-2026-12-04/baseline/app')
const phase = process.argv[4] ?? 'qq-reliability'
assert.ok(['qq-reliability', 'qq-intake'].includes(phase), 'Unsupported QQ phase')
const directory = resolve('.cache/input-output-upgrade', phase), candidate = join(directory, 'app')
assert.ok(!existsSync(candidate), 'Candidate already exists; recreate in a fresh reviewed phase')
const source = releaseTree(app)
function region(text, name) {
  const marker = `//#region ${name}\n`, start = text.indexOf(marker)
  assert.ok(start >= 0 && text.indexOf(marker, start + 1) < 0, 'Expected exactly one module: ' + name)
  const end = text.indexOf('\n//#endregion', start)
  assert.ok(end > start, 'Missing module boundary: ' + name)
  return text.slice(start, end + '\n//#endregion'.length)
}
const oldHost = readFileSync(join(app, 'local-host.js'), 'utf8'), fresh = readFileSync(join(build, 'local-host.js'), 'utf8')
const before = readFileSync(join(baseline, 'local-host.js'), 'utf8')
let host = oldHost
const updates = new Map()
const modules = ['qq-bot.ts', 'qq-bridge.ts', 'qq-approvals.ts', 'qq-approval-card.ts']
const normalized = (file, text) => file === 'qq-bot.ts' && text.includes('new WebSocket$1(')
  ? text.replace(/\bfetch\b/g, 'qqNetworkFetch').replace(/WebSocket\$1/g, 'qqNetworkSocket') : text
for (const file of modules) {
  const name = 'src/cluster/' + file, original = region(oldHost, name)
  // New network imports use private aliases, preserving every pre-existing global fetch reference.
  const updated = normalized(file, region(fresh, name))
  assert.equal(original, normalized(file, region(before, name)), 'Live QQ module differs from saved source baseline: ' + name)
  host = host.replace(original, () => updated)
  updates.set(file, updated)
}
let rollback = host
for (const file of modules) rollback = rollback.replace(updates.get(file), () => region(oldHost, 'src/cluster/' + file))
assert.equal(rollback, oldHost, 'Unexpected changes outside QQ modules')
assert.ok(host.includes('new qqNetworkSocket(') && host.includes('qqNetworkFetch(url,'), 'Expected compiled QQ network bindings')
const networkImport = 'import { fetch as qqNetworkFetch, WebSocket as qqNetworkSocket } from "undici";\n'
if (!oldHost.startsWith(networkImport)) {
  assert.ok(!oldHost.includes('qqNetworkFetch') && !oldHost.includes('qqNetworkSocket'), 'QQ import alias collision')
  host = networkImport + host
}
const ui = readFileSync(join(app, 'local-ui.js'), 'utf8'), newUi = readFileSync(join(build, 'local-ui.js'), 'utf8')
const labelRegion = region(ui, 'src/client/locales.ts'), newLabelRegion = region(newUi, 'src/client/locales.ts')
const addedLabel = '\n\t"health.qq_interaction": ["QQ 按钮处理", "QQ button processing"],'
assert.equal(newLabelRegion, labelRegion.includes('"health.qq_interaction"') ? labelRegion : labelRegion.replace('\n\t"health.qq_receive": ["QQ 图片接收", "QQ image intake"],', '\n\t"health.qq_receive": ["QQ 图片接收", "QQ image intake"],' + addedLabel), 'Unexpected locale changes')
mkdirSync(candidate, { recursive: true }); cpSync(app, candidate, { recursive: true })
writeFileSync(join(candidate, 'local-host.js'), host)
writeFileSync(join(candidate, 'local-ui.js'), ui.replace(labelRegion, () => newLabelRegion))
const release = sealReleaseCandidate(app, candidate, source)
const changed = Object.keys(release.candidate).filter(name => release.candidate[name] !== source[name])
assert.deepEqual(changed, source['local-ui.js'] === release.candidate['local-ui.js'] ? ['local-host.js'] : ['local-host.js', 'local-ui.js'])
const evidence = { at: new Date().toISOString(), candidate, changed, modules, preserved_files: Object.keys(source).length - changed.length,
  saved_source_matches_live_qq: true, only_qq_modules_network_imports_and_health_label_changed: true }
writeFileSync(join(directory, 'prepared.json'), JSON.stringify(evidence, null, 2)); console.log(JSON.stringify(evidence))
