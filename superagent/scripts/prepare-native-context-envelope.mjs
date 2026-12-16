/** Source-bound isolated candidate and plugin build; never invokes a loader or a running host. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { resolve, join, relative } from 'node:path'
import { releaseTree, sealReleaseCandidate, verifyReleaseCandidate } from './release-candidate.mjs'
const root = realpathSync('.'), directory = resolve(process.argv[2] ?? '.cache/candidates/native-context-envelope-2026-12-10'), candidate = join(directory, 'app'), sourceApp = resolve('.local-cluster/app')
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
const within = (base, path) => { const result = relative(base, path); return !!result && !result.startsWith('..') && !result.includes(':') }
assert.ok(same(root, resolve('.')) && within(root, directory) && within(resolve('.cache/candidates'), directory), 'Candidate must be project-local')
assert.ok(!same(candidate, sourceApp) && !within(sourceApp, candidate), 'Refusing production app build path')
let ancestor = directory; while (!existsSync(ancestor)) ancestor = resolve(ancestor, '..')
assert.ok(!lstatSync(ancestor).isSymbolicLink() && same(realpathSync(ancestor), ancestor), 'Candidate ancestor is a link or junction')
assert.ok(!existsSync(candidate) && !existsSync(join(directory, 'release.json')), 'Candidate already exists; never reseal old artifacts')
mkdirSync(join(directory, 'baseline'), { recursive: true }); mkdirSync(join(directory, 'checks'), { recursive: true })
const buildSource = () => {
  const files = []
  for (const folder of ['src', 'tests', 'prompts', 'skills', 'locale']) if (existsSync(folder))
    for (const name of readdirSync(folder, { recursive: true })) if (lstatSync(join(folder, name)).isFile()) files.push(join(folder, name))
  for (const file of ['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'tsdown.config.ts', 'tsdown.local.config.ts', 'vitest.config.ts', 'scripts/release-candidate.mjs',
    'scripts/prepare-native-context-envelope.mjs', 'scripts/verify-native-context-envelope.mjs', 'scripts/audit-native-context-envelope.mjs']) if (existsSync(file)) files.push(file)
  return Object.fromEntries(files.sort().map(file => [file.replaceAll('\\', '/'), createHash('sha256').update(readFileSync(file)).digest('hex')]))
}
const before = buildSource(), source = existsSync(sourceApp) ? releaseTree(sourceApp) : null
writeFileSync(join(directory, 'baseline', 'build-source-files.json'), JSON.stringify(before, null, 2))
writeFileSync(join(directory, 'baseline', 'source-app-before-build.json'), JSON.stringify({ captured_before_candidate: true, root: sourceApp, files: source }, null, 2))
const pnpm = resolve('.cache/corepack/v1/pnpm/11.7.0/bin/pnpm.cjs'), commands = []
assert.ok(existsSync(pnpm), 'Cached pnpm entry missing; no automatic installation')
function run(name, command, args, env = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 })
  writeFileSync(join(directory, 'checks', name + '.log'), (result.stdout ?? '') + (result.stderr ?? '') + (result.error ? String(result.error) : ''))
  const record = { name, command, args, environment: env, exit_code: result.status, signal: result.signal, error: result.error?.code }
  commands.push(record); assert.equal(result.status, 0, name + ' failed; inspect log')
}
const evidence = { version: 1, candidate, source_app: sourceApp, source_present: source !== null, commands, node: process.version,
  production_app_written: false, production_database_modified: false, host_reloaded: false, real_models: false }
try {
  run('local-build', process.execPath, [pnpm, '--config.verify-deps-before-run=false', 'local:build'], { CLUSTER_BUILD_DIR: relative(root, candidate).replaceAll('\\', '/') })
  for (const file of ['local-host.js', 'local-ui.js', 'dsh-worker.js', 'pdf-worker.js', 'document-worker.js']) assert.ok(existsSync(join(candidate, file)), 'Missing candidate artifact: ' + file)
  assert.deepEqual(buildSource(), before, 'Build source changed while building')
  run('compiled-before-seal', process.execPath, ['scripts/verify-native-context-envelope.mjs', directory])
  if (source) { sealReleaseCandidate(sourceApp, candidate, source); verifyReleaseCandidate(sourceApp, candidate) }
  run('plugin-build', process.execPath, [pnpm, '--config.verify-deps-before-run=false', 'build'])
  for (const file of ['index.js', 'index.d.ts', 'client.js', 'dsh-worker.js']) assert.ok(existsSync(join(root, 'lib', file)), 'Missing plugin artifact: ' + file)
  assert.deepEqual(buildSource(), before, 'Build inputs changed after candidate sealing')
  if (source) verifyReleaseCandidate(sourceApp, candidate)
  evidence.candidate_files = releaseTree(candidate); evidence.plugin_files = releaseTree(resolve('lib')); evidence.source_files = before
  evidence.release_sha256 = source ? createHash('sha256').update(readFileSync(join(directory, 'release.json'))).digest('hex') : null
  evidence.built = true
} catch (error) { evidence.built = false; evidence.error = error.message; throw error }
finally { writeFileSync(join(directory, 'build-evidence.json'), JSON.stringify(evidence, null, 2)) }
process.stdout.write(JSON.stringify({ candidate, built: evidence.built, source_binding: !!source, loaded: false }) + '\n')
