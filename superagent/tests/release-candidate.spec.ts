import { afterEach, expect, it } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { dirname, join, relative, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import JSZip from 'jszip'
import { inputDigest, manifestName, readVerifiedBuild, writeBuildManifest } from '../scripts/build-manifest.ts'

const temporaryRoot = resolve('.cache/rc'), directories: string[] = []
// A second level of isolation can put SQLite's generated backup path past MAX_PATH.
// Keep the package fixture under the project so it still resolves its dependencies.
const backupPath = join(temporaryRoot, 'case-XXXXXX', '.cache/input-output-upgrade',
  'delivery-plan-isolation-backup-0000000000000', 'orchestrator.sqlite')
// SQLite also needs room for a sibling rollback journal.
const databaseRoot = process.platform === 'win32' && (backupPath + '-journal').length >= 260
  ? resolve(tmpdir()) : temporaryRoot
afterEach(() => {
  for (const directory of directories.splice(0)) {
    const base = dirname(directory)
    const child = relative(base, directory)
    if (![databaseRoot, temporaryRoot].includes(base) || !/^(?:case|build)-[a-zA-Z0-9]{6}$/.test(child) ||
        resolve(base, child) !== directory) throw new Error('Unsafe test cleanup')
    rmSync(directory, { recursive: true, force: true, maxRetries: 5 })
  }
})
function fixture(phaseName = 'native-result-deltas') {
  mkdirSync(databaseRoot, { recursive: true })
  const root = mkdtempSync(join(databaseRoot, 'case-')); directories.push(root)
  const app = join(root, '.local-cluster/app'), phase = join(root, '.cache/input-output-upgrade', phaseName)
  const candidate = join(phase, 'app'), manifest = join(phase, 'release.json')
  mkdirSync(app, { recursive: true }); mkdirSync(candidate, { recursive: true }); mkdirSync(join(root, 'scripts'))
  for (const name of ['load-input-output-upgrade.mjs', 'release-candidate.mjs'])
    if (existsSync(resolve('scripts', name))) cpSync(resolve('scripts', name), join(root, 'scripts', name))
  mkdirSync(join(root, '.local-cluster/data'), { recursive: true })
  const db = new DatabaseSync(join(root, '.local-cluster/data/orchestrator.sqlite'))
  for (const table of ['cluster_task_group', 'cluster_memory_job', 'ticket']) db.exec(`CREATE TABLE ${table} (value TEXT)`)
  db.exec('CREATE TABLE kv (key TEXT, value TEXT); CREATE TABLE effect (value TEXT)'); db.close()
  writeFileSync(join(app, 'local-host.js'), 'old host'); writeFileSync(join(app, 'shared.js'), 'old shared')
  cpSync(app, candidate, { recursive: true }); writeFileSync(join(candidate, 'local-host.js'), 'new host')
  const tree = (path: string) => Object.fromEntries(readdirSync(path).sort().map(name => [name,
    createHash('sha256').update(readFileSync(join(path, name))).digest('hex')]))
  const release = { version: 1, source_app: tree(app), candidate: tree(candidate) }
  writeFileSync(manifest, JSON.stringify(release))
  const run = (mode: string) => {
    const result = spawnSync(process.execPath, ['scripts/load-input-output-upgrade.mjs', mode, phaseName],
      { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10000 })
    if (result.error) throw result.error
    return { code: result.status, output: result.stdout + result.stderr }
  }
  const backups = () => readdirSync(join(root, '.cache/input-output-upgrade')).filter(name => name.includes('-backup-'))
  return { root, app, candidate, manifest, release, run, backups }
}
it('backs up a candidate made from the current complete app', () => {
  const h = fixture(), result = h.run('prepare')
  expect(result.code, result.output).toBe(0); expect(h.backups()).toHaveLength(1)
})
it('retains the same provenance and idle gates for the QQ reliability phase', () => {
  const h = fixture('qq-reliability')
  expect(h.run('prepare').code).toBe(0)
  writeFileSync(join(h.app, 'shared.js'), 'concurrent change')
  const result = h.run('guard')
  expect(result.code).not.toBe(0); expect(result.output).toContain('Live app changed after candidate creation')
})
it('rejects a legacy candidate without source provenance before creating a backup', () => {
  const h = fixture(); rmSync(h.manifest)
  const result = h.run('prepare')
  expect(result.code).not.toBe(0); expect(result.output).toContain('Release manifest missing'); expect(h.backups()).toEqual([])
})
it('rejects a candidate prepared before another release changed an unrelated module', () => {
  const h = fixture(); writeFileSync(join(h.app, 'shared.js'), 'AGY fix installed after candidate creation')
  const result = h.run('prepare')
  expect(result.code).not.toBe(0); expect(result.output).toContain('Live app changed after candidate creation'); expect(h.backups()).toEqual([])
})
it('rejects a candidate when its compiled host changed after sealing', () => {
  const h = fixture(); writeFileSync(join(h.candidate, 'local-host.js'), 'unverified host')
  const result = h.run('prepare')
  expect(result.code).not.toBe(0); expect(result.output).toContain('Candidate changed after verification'); expect(h.backups()).toEqual([])
})
it('rejects an unsupported release manifest', () => {
  const h = fixture(); writeFileSync(h.manifest, JSON.stringify({ ...h.release, version: 2 }))
  const result = h.run('prepare')
  expect(result.code).not.toBe(0); expect(result.output).toContain('Unsupported release manifest'); expect(h.backups()).toEqual([])
})
it('rejects a replaced manifest after backup even when the app and candidate still match', () => {
  const h = fixture(), prepared = h.run('prepare'); expect(prepared.code, prepared.output).toBe(0)
  writeFileSync(h.manifest, JSON.stringify({ ...h.release, note: 'replaced after backup' }))
  const result = h.run('guard')
  expect(result.code).not.toBe(0); expect(result.output).toContain('Release manifest changed since backup')
})
it('refuses installation if another release changed the app after backup', () => {
  const h = fixture(), prepared = h.run('prepare'); expect(prepared.code, prepared.output).toBe(0)
  writeFileSync(join(h.app, 'shared.js'), 'newer unrelated release')
  const result = h.run('install')
  expect(result.code).not.toBe(0); expect(readFileSync(join(h.app, 'shared.js'), 'utf8')).toBe('newer unrelated release')
  expect(readFileSync(join(h.app, 'local-host.js'), 'utf8')).toBe('old host')
})
it('installs a verified fresh candidate while preserving unrelated files', () => {
  const h = fixture(), prepared = h.run('prepare'); expect(prepared.code, prepared.output).toBe(0)
  const guarded = h.run('guard'); expect(guarded.code, guarded.output).toBe(0)
  const installed = h.run('install'); expect(installed.code, installed.output).toBe(0)
  expect(readFileSync(join(h.app, 'local-host.js'), 'utf8')).toBe('new host')
  expect(readFileSync(join(h.app, 'shared.js'), 'utf8')).toBe('old shared')
})
it.each(['planning-files', 'qq-button-permission', 'qq-intake', 'native-context-envelope', 'agy-sandbox-codex-worker', 'agy-worker-m1-followup', 'runtime-account-cache', 'agy-delivery-reliability', 'agy-acp-startup', 'assistant-author', 'agy-mode-recovery'])('runs the same source, backup and install guards for %s', phase => {
  const h = fixture(phase)
  for (const mode of ['prepare', 'guard', 'install']) {
    const result = h.run(mode); expect(result.code, result.output).toBe(0)
  }
  expect(h.backups()).toHaveLength(1)
  expect(readFileSync(join(h.app, 'local-host.js'), 'utf8')).toBe('new host')
  expect(readFileSync(join(h.app, 'shared.js'), 'utf8')).toBe('old shared')
})
it('checks assistant-author startup indexes against the original conversation and preserves original rows', () => {
  const h = fixture('assistant-author')
  const db = new DatabaseSync(join(h.root, '.local-cluster/data/orchestrator.sqlite'))
  try {
    db.prepare('INSERT INTO kv VALUES (?,?)').run('master-chat:empty', '{}')
    expect(h.run('prepare').code).toBe(0)
    db.prepare('INSERT INTO kv VALUES (?,?)').run('master-chat-memory-index:empty', '0')
    expect(h.run('verify-data').code).toBe(0)
    db.prepare('UPDATE kv SET value=? WHERE key=?').run('1', 'master-chat-memory-index:empty')
    expect(h.run('verify-data').output).toContain('Derived index does not match original revision')
    db.prepare('UPDATE kv SET value=? WHERE key=?').run('0', 'master-chat-memory-index:empty')
    db.prepare('UPDATE kv SET value=? WHERE key=?').run('{"changed":true}', 'master-chat:empty')
    expect(h.run('verify-data').output).toContain('Original KV changed')
  } finally { db.close() }
})
it('allows only schema 14 to 15 in the M1 preservation check and rejects other business changes', () => {
  const h = fixture('native-file-m1'), filename = join(h.root, '.local-cluster/data/orchestrator.sqlite')
  const db = new DatabaseSync(filename)
  db.prepare('INSERT INTO kv VALUES (?,?)').run('schema', '14')
  db.prepare('INSERT INTO kv VALUES (?,?)').run('business-setting', '"unchanged"')
  expect(h.run('prepare').code).toBe(0)
  db.prepare('UPDATE kv SET value=? WHERE key=?').run('15', 'schema')
  const verified = h.run('verify-data'); expect(verified.code, verified.output).toBe(0)
  db.prepare('UPDATE kv SET value=? WHERE key=?').run('"changed"', 'business-setting')
  const refused = h.run('verify-data'); expect(refused.code).not.toBe(0); expect(refused.output).toContain('Original KV changed: business-setting')
  db.close()
})

function buildFixture() {
  mkdirSync(temporaryRoot, { recursive: true })
  const root = mkdtempSync(join(temporaryRoot, 'build-')); directories.push(root)
  const project = join(root, 'superagent'), app = join(root, 'isolated build')
  for (const folder of [app, join(project, 'scripts'), join(project, 'src'), join(root, 'tools')]) mkdirSync(folder, { recursive: true })
  cpSync(resolve('scripts/build-manifest.ts'), join(project, 'scripts/build-manifest.ts'))
  for (const file of ['tsconfig.json', 'tsdown.local.config.ts', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'src/index.ts',
    'scripts/start-local.ps1', 'scripts/stop-local.ps1', 'scripts/apply-update.ps1', 'scripts/load-input-output-upgrade.mjs',
    'scripts/release-candidate.mjs', 'LICENSE', 'cordis.patch.yml']) writeFileSync(join(project, file), file)
  writeFileSync(join(project, 'package.json'), JSON.stringify({ type: 'module', version: '1.2.3' }))
  for (const file of ['启动AGENTS.cmd', '终止AGENTS.cmd', 'LICENSE']) writeFileSync(join(root, file), 'setlocal\n')
  const files = new Map(['local-host.js', 'local-ui.js', 'document-worker.js', 'dsh-worker.js', 'pdf-worker.js',
    'visual-chart-12345678.js', 'shared-12345678.js', 'styles.css'].map(name => [name, `/* AGENTS build 1.2.3 */\n// ${name}`]))
  for (const [name, bytes] of files) writeFileSync(join(app, name), bytes)
  writeBuildManifest(app, '1.2.3', inputDigest(project), files)
  return { root, project, app, files, verify: () => readVerifiedBuild(project, app, '1.2.3') }
}

it('binds every worker, chunk and asset to the build outputs, including same-version replacements', () => {
  const h = buildFixture()
  expect(h.verify().size).toBe(h.files.size + 1)
  for (const [name, bytes] of h.files) {
    writeFileSync(join(h.app, name), bytes + '\n// another build')
    expect(h.verify).toThrow(/SHA-256 mismatch/)
    writeFileSync(join(h.app, name), bytes)
  }
  writeFileSync(join(h.app, 'stale.js'), 'old chunk')
  expect(h.verify).toThrow(/file set/)
  rmSync(join(h.app, 'stale.js'))
  rmSync(join(h.app, 'visual-chart-12345678.js'))
  expect(h.verify).toThrow(/file set/)
})

it('refuses stale source inputs, incomplete manifests and missing required build workers', () => {
  const h = buildFixture()
  expect(() => readVerifiedBuild(h.project, h.app, '1.2.4')).toThrow(/version mismatch/)
  writeFileSync(join(h.project, 'src/index.ts'), 'changed source')
  expect(h.verify).toThrow(/inputs changed/)
  rmSync(join(h.app, manifestName))
  expect(h.verify).toThrow(/Missing build-manifest/)
  h.files.delete('pdf-worker.js')
  rmSync(join(h.app, 'pdf-worker.js'))
  expect(() => writeBuildManifest(h.app, '1.2.3', inputDigest(h.project), h.files)).toThrow(/Missing required build entry/)
})

it('builds matching complete and patch archives, rejects corrupt baselines and mixed full archives', async () => {
  const { root, app, verify } = buildFixture()
  cpSync(resolve('../tools/pack-update-patch.mjs'), join(root, 'tools/pack-update-patch.mjs'))
  const base = new JSZip(), basePath = join(root, 'base.zip')
  for (const name of ['runtime/node.exe', 'superagent/node_modules/test/index.js', 'superagent/package.json',
    'superagent/pnpm-lock.yaml', 'superagent/.local-cluster/app/stale.js']) base.file('old/' + name, name.split('/').at(-1)!)
  const bytes = await base.generateAsync({ type: 'nodebuffer' })
  writeFileSync(basePath, bytes)
  const run = (out: string, ...args: string[]) => {
    const result = spawnSync(process.execPath, ['tools/pack-update-patch.mjs', '--app-dir', app, '--out', out, ...args],
      { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 10000 })
    if (result.error) throw result.error
    return { code: result.status, output: result.stderr + result.stdout }
  }
  writeFileSync(basePath + '.sha256', '0'.repeat(64))
  expect(run('release', '--base-zip', basePath).output).toContain('SHA-256 mismatch')
  writeFileSync(basePath + '.sha256', createHash('sha256').update(bytes).digest('hex'))
  const packed = run('release', '--base-zip', basePath)
  expect(packed.code, packed.output).toBe(0)
  const prefix = 'AGENTS-ver1.2.3-windows-x64/', appPrefix = 'superagent/.local-cluster/app/'
  const fullPath = join(root, 'release/AGENTS-ver1.2.3-windows-x64.zip')
  const full = await JSZip.loadAsync(readFileSync(fullPath))
  const patch = await JSZip.loadAsync(readFileSync(join(root, 'release/AGENTS-ver1.2.3-app-patch.zip')))
  expect(full.file(prefix + appPrefix + 'stale.js')).toBeNull()
  for (const [name, content] of verify()) expect(await patch.file(appPrefix + name)!.async('nodebuffer')).toEqual(content)
  for (const [name, entry] of Object.entries(patch.files))
    expect(await full.file(prefix + name)!.async('nodebuffer')).toEqual(await entry.async('nodebuffer'))
  expect(run('validated', '--full-zip', fullPath).code).toBe(0)
  full.file(prefix + appPrefix + 'pdf-worker.js', 'mixed build')
  writeFileSync(fullPath, await full.generateAsync({ type: 'nodebuffer' }))
  expect(run('invalid', '--full-zip', fullPath).output).toContain('Hash mismatch inside zip')
  expect(existsSync(join(root, 'invalid/update-manifest.json'))).toBe(false)
}, 20000)
