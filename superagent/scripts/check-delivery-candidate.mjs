/** Exercise a sealed candidate on loopback with a new SQLite store and no account calls. */
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { resolve, join } from 'node:path'
import { createHash } from 'node:crypto'
import { readFileSync, mkdtempSync, writeFileSync, cpSync, existsSync, mkdirSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { releaseTree, verifyReleaseCandidate, sealReleaseCandidate } from './release-candidate.mjs'
const name = process.argv[2]
const startup = name?.startsWith('agy-delivery-acp-')
assert.match(name, /^agy-delivery-[a-z0-9-]+$/)
const dir = resolve('.cache/candidates', name), candidate = join(dir, 'app'), live = resolve('.local-cluster/app')
const parent = verifyReleaseCandidate(live, candidate)
const inputs = JSON.parse(readFileSync(join(dir,'baseline/build-source-files.json'),'utf8'))
const hash = data => createHash('sha256').update(data).digest('hex')
for (const [path,digest] of Object.entries(inputs)) assert.equal(hash(readFileSync(path)),digest,path)
const files = Object.keys(parent.candidate)
const backend = files.filter(f=>/^(local-host|dsh-reasoner.*)\.js$/.test(f)).map(f=>readFileSync(join(candidate,f),'utf8')).join('\n')
for (const marker of [...startup ? ['agents.agy.startup', '未发送本轮内容', 'messages/:messageId/resend'] : [], 'agents.agy.preflight','systemPrompt.append','delivery-summary','CreateFileW','ReadFile','agents.input.timing','accountSnapshots']) assert.ok(backend.includes(marker), marker)
const work = mkdtempSync(join(dir,'smoke-')), listener = createServer()
listener.listen(0,'127.0.0.1'); await once(listener,'listening')
const port = listener.address().port
assert.notEqual(port,4178); listener.close(); await once(listener,'close')
const child = spawn(process.execPath,[join(candidate,'local-host.js')],{ cwd:work, windowsHide:true,
  env:{...process.env, CLUSTER_LOCAL_PORT:String(port), CLUSTER_LOCAL_DATA_DIR:join(work,'data')}, stdio:['ignore','pipe','pipe'] })
const closed = once(child,'close')
let output = ''
child.stdout.on('data', data => output += data)
child.stderr.on('data', data => output += data)
const get = async (path, expected=200, init={}) => {
  const res = await fetch('http://127.0.0.1:'+port+path, { ...init, headers:{'x-orchestrator-request':'1',...init.headers},signal:AbortSignal.timeout(5000) })
  assert.equal(res.status,expected,path)
  return Buffer.from(await res.arrayBuffer())
}
try {
  for (let i = 0; i < 80 && !output.includes('Agent Cluster:') && child.exitCode === null; i++) await delay(200)
  assert.ok(output.includes('Agent Cluster:'),output.slice(-500))
  await get('/')
  const ui = await get('/local-ui.js')
  assert.equal(hash(ui),parent.candidate['local-ui.js'])
  for (const marker of [...startup ? ['重新发送', 'messages/:messageId/resend'] : [], '重新生成总结','查看交付文件','delivery-summary','agents.runtime-account.v1.']) assert.ok(ui.toString().includes(marker),marker)
  await get('/orchestrator/api/conversations')
  await get('/orchestrator/api/task-groups/00000000-0000-4000-8000-000000000000/delivery-summary',404,
    { method:'POST',headers:{'content-type':'application/json','idempotency-key':'synthetic'},body:JSON.stringify({manifest_hash:'stale',failure_seq:1}) })
} finally {
  if (child.exitCode === null) child.kill()
  await closed
  writeFileSync(join(work,'host.log'), output)
}
assert.deepEqual(verifyReleaseCandidate(live, candidate),parent)
const report = { name,port,verified:true, files:files.length, ui:parent.candidate['local-ui.js'], input_count:Object.keys(inputs).length }
writeFileSync(join(work,'smoke.json'), JSON.stringify(report,null,2))
if (process.argv[3] === '--stage') {
  const dest = resolve('.cache/input-output-upgrade', startup ? 'agy-acp-startup' : 'agy-delivery-reliability'), app = join(dest,'app')
  assert.ok(!existsSync(dest))
  const keep = Object.keys(parent.source_app).filter(f=>!files.includes(f))
  for (const file of keep) assert.match(file,/^(dsh-reasoner|visual-.+|office-input)-[\w-]+\.js$/)
  mkdirSync(dest)
  cpSync(candidate,app,{recursive:true})
  for (const file of keep) cpSync(join(live,file),join(app,file))
  assert.deepEqual(releaseTree(app),{ ...parent.source_app,...parent.candidate })
  const sealed = sealReleaseCandidate(live,app,parent.source_app)
  report.preserved_chunks = keep
  report.changed = files.filter(f=>sealed.candidate[f]!==parent.source_app[f])
  writeFileSync(join(dest,'prepared.json'), JSON.stringify(report,null,2))
}
console.log(report)
