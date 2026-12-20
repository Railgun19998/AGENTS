/** Cross-call and crash-safe leases; unknown, linked and modified trees are never reclaimed. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, symlinkSync, existsSync, mkdirSync, utimesSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acquireAgyRules, ruleDirectoryOperation } from '../src/executor/adapters/agy-rule-cache.ts'
const cleanup: (() => void)[] = []
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()))
function fixture() {
  const base = mkdtempSync(join(tmpdir(), 'agy-rule-cache-')), root = join(base, 'agy-rules-v1')
  cleanup.push(() => rmSync(base, { recursive: true, force: true }))
  return { base, root, acquire: (identity = 'scope', files: Record<string, string> = { '.agents/agents/rules.md': 'rules' }, signal = new AbortController().signal) => acquireAgyRules(base, identity, files, signal) }
}
it('publishes one immutable version under concurrent acquisition, isolates scope and content, and retains in-use versions', async () => {
  const h = fixture(), [one, two] = await Promise.all([h.acquire(), h.acquire()])
  expect(one.directory).toBe(two.directory); expect(one.token).not.toBe(two.token)
  const changed = await h.acquire('scope', { '.agents/agents/rules.md': 'changed' }), foreign = await h.acquire('other-scope')
  expect(new Set([one.directory, changed.directory, foreign.directory]).size).toBe(3)
  await one.close()
  await ruleDirectoryOperation({ operation: 'collect', root: h.root, keep: 0 })
  expect(existsSync(two.directory)).toBe(true)
  expect(readFileSync(join(two.directory, '.agents/agents/rules.md'), 'utf8')).toBe('rules')
  await two.close(); await changed.close(); await foreign.close()
  await ruleDirectoryOperation({ operation: 'collect', root: h.root, keep: 0 })
  expect(existsSync(two.directory)).toBe(false)
})
it('keeps the most recently used rules even when their hash sorts first', async () => {
  const h = fixture(), pair = [await h.acquire('one'), await h.acquire('two')].sort((a, b) => a.key.localeCompare(b.key))
  for (const lease of pair) await lease.close()
  utimesSync(join(h.root, '.leases', pair[1]!.key), 100, 100)
  await ruleDirectoryOperation({ operation: 'collect', root: h.root, keep: 1 })
  expect(existsSync(pair[0]!.directory)).toBe(true)
  expect(existsSync(pair[1]!.directory)).toBe(false)
})
it('reacquires a lock released between exclusive creation and inspection', async () => {
  const h = fixture(), one = await h.acquire(), lock = join(h.root, '.lock-' + one.key)
  writeFileSync(lock, 'held')
  let released = false
  vi.doMock('node:fs', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    return { ...fs, lstatSync(file: string) {
      if (file === lock && !released) { released = true; fs.unlinkSync(lock) }
      return fs.lstatSync(file)
    } }
  })
  try {
    await one.close()
    expect(released).toBe(true)
    expect(existsSync(join(h.root, '.leases', one.key, one.token + '.json'))).toBe(false)
  } finally { vi.doUnmock('node:fs') }
})
it.runIf(process.platform === 'win32').each([false, true])('keeps the lock across rename failures without replacing a competing publication (%s)', async conflict => {
  const h = fixture()
  let target = '', calls = 0
  vi.doMock('node:fs', async () => {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs')
    return { ...fs, renameSync(from: string, to: string) {
      expect(fs.readdirSync(h.root).some(name => name.startsWith('.lock-'))).toBe(true)
      if (++calls === 1) {
        if (conflict) { target = to; fs.mkdirSync(to); fs.writeFileSync(join(to, 'foreign'), 'preserve') }
        throw Object.assign(new Error('sharing violation'), { code: 'EPERM' })
      }
      fs.renameSync(from, to)
    } }
  })
  try {
    if (conflict) {
      await expect(h.acquire()).rejects.toThrow('未覆盖')
      expect(readFileSync(join(target, 'foreign'), 'utf8')).toBe('preserve')
    } else {
      const lease = await h.acquire()
      expect(calls).toBe(2)
      expect(existsSync(lease.directory)).toBe(true)
      await lease.close()
    }
  } finally { vi.doUnmock('node:fs') }
})
it('refuses modified versions and foreign ownership without overwriting them', async () => {
  const h = fixture(), one = await h.acquire(), file = join(one.directory, '.agents/agents/rules.md')
  writeFileSync(file, 'foreign edit')
  await expect(h.acquire()).rejects.toThrow('变化')
  await ruleDirectoryOperation({ operation: 'collect', root: h.root, keep: 0 })
  expect(readFileSync(file, 'utf8')).toBe('foreign edit')
  await one.close()
  const other = fixture(); mkdirSync(other.root); writeFileSync(join(other.root, 'foreign.txt'), 'preserve')
  await expect(other.acquire()).rejects.toThrow('所有权')
})
it('reaps only confirmed dead local leases and owned pending publications, retaining unknown remote owners', async () => {
  const h = fixture(), one = await h.acquire(), two = await h.acquire('remote')
  const child = spawnSync(process.execPath, ['-e', 'process.stdout.write("done")'], { windowsHide: true })
  expect(child.status).toBe(0)
  const lease = join(h.root, '.leases', one.key, one.token + '.json'), data = JSON.parse(readFileSync(lease, 'utf8'))
  writeFileSync(lease, JSON.stringify({ ...data, pid: child.pid }))
  const remote = join(h.root, '.leases', two.key, two.token + '.json'), remoteData = JSON.parse(readFileSync(remote, 'utf8'))
  writeFileSync(remote, JSON.stringify({ ...remoteData, pid: null, remote: true }))
  const pending = join(h.root, '.pending-' + crypto.randomUUID()); mkdirSync(pending)
  writeFileSync(join(pending, '.pending.json'), JSON.stringify({ owner: data.owner, pid: child.pid }))
  await ruleDirectoryOperation({ operation: 'collect', root: h.root, keep: 0 })
  expect(existsSync(one.directory)).toBe(false); expect(existsSync(pending)).toBe(false)
  expect(existsSync(two.directory)).toBe(true)
  await two.close()
})
it('rejects junctions and traversal before writing rules, and releases cancellation acquisitions', async () => {
  const h = fixture(), outside = join(h.base, 'outside'); mkdirSync(outside)
  symlinkSync(outside, h.root, process.platform === 'win32' ? 'junction' : 'dir')
  await expect(h.acquire()).rejects.toThrow(/链接|junction/)
  expect(readdirSync(outside)).toEqual([])
  const safe = fixture()
  await expect(safe.acquire('scope', { '../outside': 'bad' })).rejects.toThrow('路径')
  const abort = new AbortController(); abort.abort()
  await expect(safe.acquire('scope', undefined, abort.signal)).rejects.toThrow()
  expect(readdirSync(safe.root).filter(name => name.startsWith('v1-'))).toEqual([])
})
