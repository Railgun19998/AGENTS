/** Repeat isolated synthetic QQ and protection checks. Freeze logs only after all children close. */
import { mkdirSync, mkdtempSync, cpSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const root = resolve('.'), out = mkdtempSync(resolve('.cache/dr-')), work = join(out, 'superagent')
const mode = process.argv[2] ?? 'all'
assert.ok(['all','qq','core'].includes(mode))
console.log(out)
mkdirSync(work)
for (const name of ['src','tests','scripts','docs','LICENSE','examples/profile.cordis.patch.yml','README.md','SETUP.md','package.json','tsconfig.json','vitest.config.ts','locale','prompts','skills','tsdown.local.config.ts','tsdown.config.ts','pnpm-lock.yaml'])
  cpSync(name, join(work, name), { recursive: true })
cpSync('../README.md', join(out, 'README.md'))
cpSync('../docs/model-integration.md', join(out, 'docs/model-integration.md'))
const results = []
async function check(name, args) {
  const temp = join(out, name), report = join(temp, 'vitest.json')
  mkdirSync(temp)
  const command = [join(root, 'node_modules/vitest/vitest.mjs'), 'run', '--maxWorkers=1', '--reporter=json', '--outputFile=' + report, ...args]
  const child = spawn(process.execPath, command, { cwd: work, windowsHide: true, env: { ...process.env, TMP: temp, TEMP: temp, TMPDIR: temp } })
  let log = ''
  for (const stream of [child.stdout,child.stderr]) stream.setEncoding('utf8').on('data', s => log += s)
  const code = await new Promise((resolve,reject) => { child.once('error',reject); child.once('close',resolve) })
  writeFileSync(join(temp,'run.log'), log)
  let r
  try { r = JSON.parse(readFileSync(report, 'utf8')) } catch { /* keep failed startups distinct */ }
  const result = { name, args, code, passed: r?.numPassedTests ?? null, failed: r?.numFailedTests ?? null,
    skipped: r?.numPendingTests ?? null, timing: log.match(/QQ dispatch ms (.*)/)?.[1] ?? null }
  if (code !== 0 || !result.passed || result.failed || !r?.success) process.exitCode = 1
  results.push(result); console.log(JSON.stringify(result))
}
if (mode !== 'core') {
  const qq = ['tests/qq-images.spec.ts']
  for (let i = 1; i <= 3; i++) await check('target-' + i, [...qq, '-t', 'routes QQ image attachments'])
  for (let i = 1; i <= 2; i++) await check('serial-' + i, qq)
  for (let i = 1; i <= 2; i++) await Promise.all([1,2,3,4].map(j => check('parallel-' + i + '-' + j, qq)))
}
if (mode !== 'qq') await check('protection', ['agy-worker-boundaries','agy-worker-followup','chat-native-tools','conversations','docs',
  'native-cli','release-candidate','worker-context-delta','worker-originals'].map(n => 'tests/' + n + '.spec.ts'))
writeFileSync(join(out, 'results.json'), JSON.stringify(results,null,2))
const files = ['results.json',...results.flatMap(({name}) => readdirSync(join(out,name)).filter(f=>['vitest.json','run.log'].includes(f)).map(f=>name+'/'+f))]
writeFileSync(join(out,'manifest.json'), JSON.stringify(Object.fromEntries(files.map(f=>[f,createHash('sha256').update(readFileSync(join(out,f))).digest('hex')])),null,2))
