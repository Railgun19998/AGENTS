/** Build from the current combined source tree, keeping content-addressed files used by open clients. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { releaseTree, sealReleaseCandidate, verifyReleaseCandidate } from './release-candidate.mjs'

const base = resolve('.cache/input-output-upgrade/native-steer-prompt-1218')
const app = resolve('.local-cluster/app'), candidate = join(base, 'app')
const inputs = () => ({ ...releaseTree('src'), config: readFileSync('tsdown.local.config.ts', 'utf8') })
const snapshot = join(base, 'sources.json')
if (process.argv[2] === 'check') {
  assert.deepEqual(inputs(), JSON.parse(readFileSync(snapshot, 'utf8')), 'Source changed after build')
  verifyReleaseCandidate(app, candidate)
  console.log('Verified live baseline, candidate and combined sources.')
} else {
  const source = inputs(), before = releaseTree(app)
  mkdirSync(base, { recursive: true })
  execFileSync(process.execPath, ['node_modules/tsdown/dist/run.mjs', '--config', 'tsdown.local.config.ts'],
    { env: { ...process.env, CLUSTER_BUILD_DIR: candidate }, stdio: 'inherit' })
  const preserved = []
  for (const file of Object.keys(before)) if (!existsSync(join(candidate, file))) {
    assert.match(file, /^[\w.-]+-[\w-]{8}\.js$/)
    copyFileSync(join(app, file), join(candidate, file))
    preserved.push(file)
  }
  const backend = readFileSync(join(candidate, 'local-host.js'), 'utf8')
  const shared = Object.keys(releaseTree(candidate)).filter(f => f === 'local-host.js' || f.startsWith('dsh-reasoner-')).map(f => readFileSync(join(candidate, f), 'utf8')).join('\n')
  assert.ok(backend.includes('NATIVE_INTERMEDIATE_INSTRUCTIONS'), 'NATIVE_INTERMEDIATE_INSTRUCTIONS')
  for (const name of ['运行中收到用户插话/引导且仍需继续调用工具完成原任务时', '最终结束本轮时，只返回符合以下 JSON Schema 的纯 JSON 对象']) assert.ok(shared.includes(name), name)
  assert.deepEqual(inputs(), source, 'Source changed during build')
  writeFileSync(snapshot, JSON.stringify(source))
  const release = sealReleaseCandidate(app, candidate, before)
  console.log({ preserved, files: Object.keys(release.candidate).length, changed: Object.keys(release.candidate).filter(f => release.candidate[f] !== before[f]) })
}
