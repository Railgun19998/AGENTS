/** Exercise the actual old Windows host only in a disposable installation. Never open a live database. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { Store } from '../src/app/store.ts'


const references=['7e44d7a2a03f73c48973a9ff9c4f711a55ae3a3baaed97df4e94883609a9e19e','cf89bbbe792093172fa6c07c8da4df837b8963cc457a9ad423b472f3916eb606']
assert.equal(process.argv.length,4)
for(const [idx,dir] of process.argv.slice(2).entries()) {
const source=resolve(dir)
const old = JSON.parse(readFileSync(join(source, 'build-manifest.json'), 'utf8'))
assert.equal(old.schema, 1)
assert.ok(old.files['local-host.js'] , 'Missing host')
mkdirSync(resolve('.cache'), { recursive: true })
const work = mkdtempSync(resolve('.cache/resource-rollback-'))
const cluster = join(work, 'superagent', '.local-cluster'), data = join(cluster, 'data'), app = join(cluster, 'app')
const file = join(data, 'orchestrator.sqlite'), entry = join(app, 'local-host.js')
mkdirSync(app, { recursive: true })
for (const [name, hash] of Object.entries(old.files)) {
  assert.match(name, /^[\w-][\w.-]*$/)
  const path = join(source, name)
  assert.ok(lstatSync(path).isFile())
  const bytes = readFileSync(path)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), hash)
  writeFileSync(join(app, name), bytes, { flag: 'wx' })
}

const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: work, TMP: work, HOME: work, USERPROFILE: work }
async function launch(expectRefusal) {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  const child = spawn(process.execPath, [entry], { windowsHide: true, cwd: work, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, CLUSTER_LOCAL_DATA_DIR: data, CLUSTER_LOCAL_PORT: String(port) } })
  const done = once(child, 'exit')
  let stderr = ''
  child.stderr.on('data', bytes => { stderr += bytes })
  let timer = setTimeout(() => child.kill(), 30000)
  child.stdout.once('data', () => { clearTimeout(timer); timer = setTimeout(() => child.kill(), 4000) })
  try {
    if (expectRefusal) {
      const [code] = await done
      assert.ok(code > 0)
      assert.match(stderr, /Unsupported orchestrator database version 160002/)
      return
    }
    const url = 'http://127.0.0.1:' + port + '/orchestrator/api/local-instance'
    const headers = { 'x-orchestrator-request': '1' }
    while (child.exitCode === null && !child.signalCode) {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(500) }).catch(() => undefined)
      if (!res?.ok) { await wait(50); continue }
      const instance = await res.json()
      assert.equal(instance.pid, child.pid)
      assert.equal(instance.data_dir, data)
      assert.equal(instance.entrypoint, entry)
      const stopped = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(2500),
        headers: { ...headers, 'x-agents-action': 'stop', 'x-agents-instance': instance.nonce } })
      assert.equal(stopped.status, 200)
      assert.equal((await done)[0], 0)
      return
    }
    throw Error('Isolated old host did not start: ' + stderr.slice(-500))
  } finally {
    clearTimeout(timer)
    if (child.exitCode === null && !child.signalCode) { child.kill(); await done }
  }
}

assert.equal(old.files['local-host.js'],references[idx])
await launch(false)
const opened=new Store(file)
opened.db.prepare('INSERT INTO cluster_approval(id,group_id,value) VALUES (?,?,?)').run('new','group',JSON.stringify({decision:'approve'}))
opened.set('native-recovery:test',{result:'unknown'})
opened.set('message:new',{body:'preserved'})
opened.set('workspace-integration:test',{state:'publishing'})
assert.equal(opened.get('schema'),160002)
opened.close()
await launch(true)
const next=new Store(file)
assert.equal(next.get('schema'),160002)
next.set('workspace-integration:test',{state:'published'})
assert.equal(next.get('schema'),16)
next.close()
await launch(false)
const db=new DatabaseSync(file,{readOnly:true})
const evidence={work,host:old.files['local-host.js'],before:true,refused:160002,restarted:true,
  integrity:db.prepare('pragma integrity_check').get().integrity_check,
  message:db.prepare("SELECT value ->> '$.body' body FROM kv WHERE key='message:new'").get().body,
  receipt:db.prepare("SELECT value ->> '$.result' result FROM kv WHERE key='native-recovery:test'").get().result,
  approval:db.prepare("SELECT value ->> '$.decision' decision FROM cluster_approval WHERE id='new'").get().decision,
  events:db.prepare('select count(*) n from effect').get().n}
db.close()
assert.equal(evidence.integrity,'ok')
assert.equal(evidence.message,'preserved')
assert.equal(evidence.receipt,'unknown')
assert.equal(evidence.approval,'approve')
assert.equal(evidence.events,0)
writeFileSync(join(work,'validation.json'),JSON.stringify(evidence,null,2))
console.log(JSON.stringify(evidence))
}