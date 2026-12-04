/** Synthetic M1 resource acceptance. Each size runs in a fresh process; no business tasks or model calls. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { Store } from '../src/app/store.ts'
import { TaskAttachments } from '../src/cluster/attachments.ts'
import { StreamFileResponse } from '../src/app/file-response.ts'

const base = resolve('.cache/native-file-m1-memory')
mkdirSync(base, { recursive: true })
if (process.argv[2] !== '--worker') {
  const results = [16, 64, 192, 512].map(mib => JSON.parse(execFileSync(process.execPath, ['--experimental-transform-types', fileURLToPath(import.meta.url), '--worker', String(mib)],
    { encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 64 * 1024, env: { ...process.env, NODE_NO_WARNINGS: '1' } })))
  // V8 grows its allocation pool before plateauing. Compare the two largest inputs as well as
  // absolute external/total overhead; a whole-file copy cannot satisfy these bounds at 512 MiB.
  const growth = results.at(-1).peak_rss - results.at(-2).peak_rss
  const passed = results.every(result => result.bytes === result.downloaded && result.sha256 === result.download_sha256 && result.blob_bytes === 0)
    && growth < 32 * 1024 * 1024 && results.every(result => result.peak_external < 128 * 1024 * 1024 && result.peak_rss - result.initial_rss < 128 * 1024 * 1024)
  const report = { passed, results, largest_pair_peak_rss_growth_bytes: growth, largest_pair_threshold_bytes: 32 * 1024 * 1024, external_and_rss_overhead_budget_bytes: 128 * 1024 * 1024,
    scope: 'Fresh Node processes: streaming receive and strict Windows download. Excludes browser memory and the separate PowerShell process.' }
  writeFileSync(join(base, 'result.json'), JSON.stringify(report, null, 2) + '\n')
  process.stdout.write(JSON.stringify(report, null, 2) + '\n'); if (!passed) process.exitCode = 1
} else {
  const directory = mkdtempSync(join(base, 'sample-')), store = new Store(join(directory, 'state.sqlite'))
  store.cluster.attachments = new TaskAttachments(store.db, join(directory, 'inputs'))
  const bytes = Number(process.argv[3]) * 1024 * 1024, chunk = Buffer.alloc(64 * 1024, 0x51)
  const initial = process.memoryUsage().rss; let peak = initial, external = 0, heap = 0
  const sample = () => { const value = process.memoryUsage(); peak = Math.max(peak, value.rss); external = Math.max(external, value.external); heap = Math.max(heap, value.heapUsed) }, timer = setInterval(sample, 5)
  try {
    async function* source() { for (let offset = 0; offset < bytes; offset += chunk.length) { sample(); yield chunk.subarray(0, Math.min(chunk.length, bytes - offset)) } }
    const ref = await store.cluster.attachments.receive('synthetic.bin', source(), 'acceptance-owner', 'synthetic-key')
    const afterReceive = process.memoryUsage().rss
    const response = await store.cluster.attachments.content(ref.id, 'acceptance-owner')
    if (!(response instanceof StreamFileResponse)) throw new Error('Expected a stream')
    const hash = createHash('sha256'); let downloaded = 0
    try { await pipeline(response.stream, new Writable({ write(part: Buffer, _encoding, done) { sample(); hash.update(part); downloaded += part.length; done() } })) }
    finally { await response.close() }
    sample()
    process.stdout.write(JSON.stringify({ mib: bytes / 1024 / 1024, bytes, downloaded, sha256: ref.sha256, download_sha256: hash.digest('hex'), initial_rss: initial, peak_rss: peak,
      after_receive_rss: afterReceive, peak_external: external, peak_heap_used: heap, blob_bytes: store.db.prepare('SELECT length(data) AS n FROM cluster_attachment WHERE id=?').get(ref.id)?.n }) + '\n')
  } finally {
    clearInterval(timer); store.close()
    if (dirname(directory) !== base) throw new Error('Cleanup target escaped the acceptance root')
    rmSync(directory, { recursive: true, force: true })
  }
}
