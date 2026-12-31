/** Run offline tests in a new project copy, keeping production code, data and credentials out of the fixture. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import p from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const p0 = [
  'tests/workspace-leases.spec.ts', 'tests/workspace-fence.spec.ts',
  "tests/resource-scheduling.spec.ts",
  "tests/resource-tools.spec.ts",
  "tests/resource-recovery.spec.ts",
  "tests/file-handoff.spec.ts",
  "tests/chat-native-tools.spec.ts",
  "tests/conversations.spec.ts",
  "tests/effects.spec.ts",
  "tests/exit-holds.spec.ts",
  "tests/reported-rework.spec.ts",
  "tests/runtime-pool.spec.ts",
  "tests/delivery-recovery.spec.ts",
  "tests/app-update.spec.ts",
  "tests/meeting-check.spec.ts"
]
const p1 = [...p0, 'tests/workspace-integration.spec.ts', 'tests/workspace-publication-review.spec.ts', 'tests/workspace-store.spec.ts', "tests/host-autonomy.spec.ts", "tests/plan-revisions.spec.ts", "tests/branch-scheduling.spec.ts", "tests/native-execution.spec.ts", "tests/project-environment.spec.ts"]
const p3 = [...p1, 'tests/workspace-cold-review.spec.ts', 'tests/workspace-flow.spec.ts', 'tests/workspace-conflict-review.spec.ts', 'tests/workspace-concurrency.spec.ts', "tests/peer-communication.spec.ts", "tests/peer-limits.spec.ts", "tests/verification-window.spec.ts", "tests/resource-panel.spec.tsx", "tests/verify-scratch-rework.spec.ts"]
const suites = { p0, p1, p3, all: [], docs: ['tests/docs.spec.ts', 'tests/class-docs.spec.ts'],
  candidate: ['tests/workspace-cold-review.spec.ts', 'tests/workspace-conflict-review.spec.ts', 'tests/workspace-flow.spec.ts', 'tests/workspace-integration.spec.ts', 'tests/resource-tools.spec.ts', 'tests/resource-panel.spec.tsx', 'tests/resource-scheduling.spec.ts'],
  library: [] }
const phase = process.argv[2]
assert.ok(Object.hasOwn(suites, phase), 'Specify p0, p1, p3, all, candidate, docs or library')
const here = fileURLToPath(new URL('..', import.meta.url))
process.chdir(here)
fs.mkdirSync('.cache', { recursive: true })
const area = fs.mkdtempSync(p.resolve('.cache/resource-suite-' + phase + '-'))
const dest = p.join(area, 'AGENTS', 'superagent')
fs.mkdirSync(dest, { recursive: true })
const copy=(source,target)=>fs.cpSync(source,target,{recursive:true,force:true,preserveTimestamps:true,filter:src=>!fs.lstatSync(src).isSymbolicLink()})
for(const name of ['src','tests','docs','scripts','skills','prompts','locale','examples','package.json','README.md','tsdown.local.config.ts','tsdown.config.ts','tsconfig.json','vitest.config.ts','pnpm-lock.yaml','pnpm-workspace.yaml','.env.example','cordis.patch.yml','SETUP.md','LICENSE','.gitignore']) copy(name,p.join(dest,name))
for(const name of ['tools','docs','开发文档.md','README.md','启动AGENTS.cmd','终止AGENTS.cmd','使用说明.txt','LICENSE','.gitignore','项目介绍.md']) copy('../'+name,p.join(dest,'..',name))
if(!fs.existsSync(dest+'/node_modules'))fs.symlinkSync(p.resolve('node_modules'),dest+'/node_modules','junction')

const env = { ...process.env }
delete env.CLUSTER_LOCAL_PORT
delete env.CLUSTER_LOCAL_DATA_DIR
delete env.AGENTS_DSH_TEST_BUILD
if (phase === 'candidate') env.AGENTS_DSH_TEST_BUILD = p.resolve(process.argv[3] ?? '.cache/resource-inline-1229/candidate/app')
for (const name of suites[phase]) assert.ok(fs.statSync(p.join(dest, name)).isFile())
const workers = phase === 'all' ? 4 : phase === 'candidate' ? 1 : 3
const args = phase === 'library' ? ['node_modules/tsdown/dist/run.mjs', '--config', 'tsdown.config.ts'] :
  ['node_modules/vitest/vitest.mjs', 'run', ...suites[phase], '--maxWorkers=' + workers, '--reporter=dot', '--reporter=json', '--outputFile.json=' + p.join(area,'results.json'), '--silent']
console.log(JSON.stringify({ dest, args }))
const result = spawnSync(process.execPath, args, { cwd: dest, env, windowsHide: true, stdio: 'inherit' })
if (result.error) throw result.error
assert.equal(result.status, 0, 'Isolated ' + phase + ' validation failed')
if (phase === 'library') assert.ok(fs.statSync(p.join(dest, 'lib', 'resource-observer.js')).isFile())
