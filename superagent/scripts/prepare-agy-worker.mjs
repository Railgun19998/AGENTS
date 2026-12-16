/** Creates a fresh isolated app and binds it to the pre-build live tree. Never installs or starts a host. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { resolve, relative, join } from 'node:path'
import { releaseTree, sealReleaseCandidate, verifyReleaseCandidate } from './release-candidate.mjs'
const root = realpathSync('.'), directory = resolve(process.argv[2] ?? '.cache/candidates/agy-sandbox-codex-worker-2026-12-11-release1')
const app = join(directory, 'app'), live = resolve('.local-cluster/app')
const within = (base, path) => { const name = relative(base, path); return !!name && !name.startsWith('..') && !name.includes(':') }
assert.ok(within(resolve('.cache/candidates'), directory) && within(root, directory), 'Candidate must be project-local')
assert.ok(!existsSync(directory), 'Use a fresh directory; never bind an old candidate to a new live tree')
let ancestor = directory; while (!existsSync(ancestor)) ancestor = resolve(ancestor, '..')
assert.equal(realpathSync(ancestor).toLowerCase(), ancestor.toLowerCase(), 'No link/junction ancestors allowed')
assert.ok(!lstatSync(ancestor).isSymbolicLink() && !within(live, app) && app.toLowerCase() !== live.toLowerCase())
const sourceApp = releaseTree(live) // Captured BEFORE even creating the candidate directory.
const source = () => {
  const files = []
  for (const folder of ['src', 'tests', 'scripts', 'prompts', 'skills', 'locale'])
    for (const name of readdirSync(folder, { recursive: true })) if (lstatSync(join(folder, name)).isFile()) files.push(join(folder, name))
  files.push(...['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'vitest.config.ts', 'tsdown.config.ts', 'tsdown.local.config.ts'])
  return Object.fromEntries(files.sort().map(file => [file.replaceAll('\\', '/'), createHash('sha256').update(readFileSync(file)).digest('hex')]))
}
const before = source(), commands = []
mkdirSync(join(directory, 'baseline'), { recursive: true }); mkdirSync(join(directory, 'checks'))
writeFileSync(join(directory, 'baseline/source-app-before-build.json'), JSON.stringify({ captured_before_candidate: true, root: live, files: sourceApp }, null, 2))
writeFileSync(join(directory, 'baseline/build-source-files.json'), JSON.stringify(before, null, 2))
const evidence = { candidate: app, live, source_app_files: Object.keys(sourceApp).length, node: process.version, commands,
  host_started: false, installed: false, production_database_modified: false, real_models: false }
function run(name, args, env = {}) {
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env } })
  writeFileSync(join(directory, 'checks', name + '.log'), (result.stdout ?? '') + (result.stderr ?? '') + (result.error?.stack ?? ''))
  commands.push({ name, command: process.execPath, args, env, exit_code: result.status, error: result.error?.code }); assert.equal(result.status, 0, name + ' failed')
}
try {
  const output = relative(root, app).replaceAll('\\', '/')
  assert.ok(output.startsWith('.cache/candidates/') && !output.includes('.local-cluster'))
  run('local-build', [resolve('.cache/corepack/v1/pnpm/11.7.0/bin/pnpm.cjs'), '--config.verify-deps-before-run=false', 'local:build'], { CLUSTER_BUILD_DIR: output })
  for (const name of ['local-host.js', 'local-ui.js', 'dsh-worker.js', 'pdf-worker.js', 'document-worker.js']) assert.ok(existsSync(join(app, name)), name)
  assert.deepEqual(source(), before, 'Build inputs changed')
  run('compiled-before-seal', ['scripts/verify-native-context-envelope.mjs', directory])
  const compiled = Object.keys(releaseTree(app)).filter(file => file.endsWith('.js') && !file.startsWith('visual-')).map(file => readFileSync(join(app, file), 'utf8')).join('\n')
  for (const marker of ['read_worker_original', 'worker_bodies', 'cached_input_tokens', 'reasoning_output_tokens', 'authentication_required', 'worker_report_projection_v1']) assert.ok(compiled.includes(marker), 'Compiled behavior missing: ' + marker)
  sealReleaseCandidate(live, app, sourceApp); verifyReleaseCandidate(live, app)
  assert.deepEqual(source(), before, 'Sealed source changed')
  evidence.built = true; evidence.candidate_files = releaseTree(app)
  evidence.release_sha256 = createHash('sha256').update(readFileSync(join(directory, 'release.json'))).digest('hex')
} catch (error) { evidence.built = false; evidence.error = error.message; throw error }
finally { writeFileSync(join(directory, 'build-evidence.json'), JSON.stringify(evidence, null, 2)) }
console.log(JSON.stringify({ candidate: app, release_sha256: evidence.release_sha256, loaded: false }))
