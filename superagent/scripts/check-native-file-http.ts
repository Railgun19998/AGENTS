/** Runs the compiled candidate on an isolated port/database. Never opens the deployed task store. */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, mkdirSync, mkdtempSync, openSync, closeSync, writeSync, readFileSync, rmSync, unlinkSync, writeFileSync, readdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const candidate = resolve(process.argv[2] ?? '.cache/native-file-m1-build/app'), output = resolve(process.argv[3] ?? '.cache/native-file-m1-http')
mkdirSync(output, { recursive: true })
const directory = mkdtempSync(join(tmpdir(), 'agents-native-http-')), data = join(directory, 'data'), inputs = join(directory, 'inputs'), source = join(directory, 'synthetic.bin')
const socket = createServer(); await new Promise<void>(resolve => socket.listen(0, '127.0.0.1', resolve))
const port = (socket.address() as { port: number }).port; await new Promise<void>(resolve => socket.close(() => resolve()))
const child = spawn(process.execPath, [join(candidate, 'local-host.js')], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, CLUSTER_LOCAL_PORT: String(port), CLUSTER_LOCAL_DATA_DIR: data, CLUSTER_FILE_INPUT_DIR: inputs } })
const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
let diagnostic = ''; child.stderr.on('data', chunk => { diagnostic = (diagnostic + String(chunk)).slice(-4000) }); child.stdout.resume()
const base = `http://127.0.0.1:${port}`, headers = { 'x-orchestrator-request': '1' }
const assert = (value: unknown, message: string) => { if (!value) throw new Error(message) }
try {
  let ready = false
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error('Candidate exited: ' + diagnostic)
    try { if ((await fetch(base)).ok) { ready = true; break } } catch {}
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert(ready, 'Candidate did not start')
  const ui = await fetch(base + '/local-ui.js'), served = Buffer.from(await ui.arrayBuffer())
  const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
  assert(ui.ok && hash(served) === hash(readFileSync(join(candidate, 'local-ui.js'))), 'Served frontend does not match candidate')
  const fd = openSync(source, 'wx'), chunk = Buffer.alloc(64 * 1024, 0x61), expected = createHash('sha256')
  try { for (let index = 0; index < 256; index++) { writeSync(fd, chunk); expected.update(chunk) } } finally { closeSync(fd) }
  const expectedHash = expected.digest('hex'), key = randomUUID()
  const upload = () => fetch(base + '/orchestrator/api/attachments/content?name=' + encodeURIComponent('大文件.unknown'),
    { method: 'POST', headers: { ...headers, 'content-type': 'application/octet-stream', 'idempotency-key': key }, body: createReadStream(source) as unknown as BodyInit, duplex: 'half' } as RequestInit)
  const received = await upload(), ref = await received.json() as { id: string; sha256: string; bytes: number; file: { relative_path: string } }
  assert(received.ok && ref.sha256 === expectedHash && ref.bytes === 16 * 1024 * 1024, 'Binary upload failed')
  const replay = await upload(), repeated = await replay.json() as { id: string }; assert(replay.ok && repeated.id === ref.id, 'Idempotency replay changed identity')
  const downloaded = await fetch(`${base}/orchestrator/api/attachments/${ref.id}/content`, { headers })
  const digest = createHash('sha256'); let bytes = 0
  assert(downloaded.ok && downloaded.body, 'Binary download failed')
  await pipeline(Readable.fromWeb(downloaded.body! as never), new Writable({ write(part: Buffer, _encoding, done) { digest.update(part); bytes += part.length; done() } }))
  assert(bytes === ref.bytes && digest.digest('hex') === ref.sha256, 'Downloaded bytes do not match registration')
  const foreign = await fetch(`${base}/orchestrator/api/attachments/${ref.id}/content`, { headers: { ...headers, origin: 'https://foreign.example' } }); assert(foreign.status === 403, 'Foreign origin allowed')
  const original = join(inputs, ref.file.relative_path)
  // Client EOF can precede the server's child-process close acknowledgement by a few milliseconds.
  let released = false
  for (let attempt = 0; attempt < 50; attempt++) {
    try { writeFileSync(original, 'changed'); released = true; break }
    catch (error) { if (!['EBUSY', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert(released, 'Completed HTTP response retained its file lock')
  const mismatch = await fetch(`${base}/orchestrator/api/attachments/${ref.id}/preview`, { headers }), mismatchBody = await mismatch.json() as { code: string }
  assert(mismatch.status === 409 && mismatchBody.code === 'hash_mismatch', 'Preview bypassed hash validation')
  unlinkSync(original)
  const missing = await fetch(`${base}/orchestrator/api/attachments/${ref.id}/content`, { headers }), missingBody = await missing.json() as { code: string }
  assert(missing.status === 404 && missingBody.code === 'not_found', 'Missing original did not fail explicitly')
  const db = new DatabaseSync(join(data, 'orchestrator.sqlite'), { readOnly: true })
  let schema: number, blobBytes: number, tasks: number
  try {
    schema = JSON.parse(String(db.prepare("SELECT value FROM kv WHERE key='schema'").get()!.value))
    blobBytes = Number(db.prepare('SELECT length(data) AS n FROM cluster_attachment WHERE id=?').get(ref.id)!.n)
    tasks = Number(db.prepare('SELECT count(*) AS n FROM cluster_task_group').get()!.n)
    assert(schema === 15 && blobBytes === 0 && tasks === 0, 'Schema, BLOB or business-task invariant failed')
  } finally { db.close() }
  assert(readdirSync(join(inputs, '.receiving')).length === 0, 'Unfinished upload remained')
  const report = { passed: true, at: new Date().toISOString(), candidate, schema, bytes, sha256: ref.sha256, frontend_sha256: hash(served), blob_bytes: blobBytes,
    business_tasks: tasks, checks: ['compiled-host', 'served-frontend-hash', '16MiB-binary-upload-download', 'idempotency', 'foreign-origin-denial', 'preview-hash-mismatch', 'missing-file', 'temporary-cleanup'] }
  writeFileSync(join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n'); process.stdout.write(JSON.stringify(report, null, 2) + '\n')
} finally {
  child.kill(); await exited
  if (dirname(directory) !== tmpdir() || !basename(directory).startsWith('agents-native-http-')) throw new Error('Cleanup escaped isolated temporary directory')
  rmSync(directory, { recursive: true, force: true })
}
