/** Build an incremental Windows hot-update patch archive and update-manifest.json for GitHub Releases or a static mirror. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { readVerifiedBuild } from '../superagent/scripts/build-manifest.ts'

const root = fs.realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
const superagentDir = join(root, 'superagent')
const JSZip = createRequire(join(superagentDir, 'package.json'))('jszip')
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function parseArgs(argv) {
  const args = { repo: 'Railgun19998/AGENTS', notes: '' }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${flag}`)
      return argv[++i]
    }
    if (flag === '--tag') args.tag = next()
    else if (flag === '--out') args.out = next()
    else if (flag === '--repo') args.repo = next()
    else if (flag === '--notes') args.notes = next()
    else if (flag === '--notes-file') args.notes = fs.readFileSync(resolve(next()), 'utf8').trim()
    else if (flag === '--full-zip') args.fullZip = resolve(next())
    else if (flag === '--base-zip') args.baseZip = resolve(next())
    else if (flag === '--app-dir') args.appDir = resolve(next())
    else if (flag === '--runtime-major') args.runtimeMajor = Number.parseInt(next(), 10)
    else if (flag === '--help' || flag === '-h') {
      console.log('Usage: node tools/pack-update-patch.mjs [--app-dir path] [--tag verX.Y.Z] [--out dir] [--repo owner/name] [--notes text | --notes-file path] [--full-zip path | --base-zip path] [--runtime-major 22]')
      console.log('--full-zip verifies an existing Windows release. --base-zip builds one using a trusted previous ZIP, its .sha256 sidecar, and an unchanged lockfile.')
      process.exit(0)
    } else throw new Error(`Unknown argument: ${flag}`)
  }
  assert.ok(!(args.baseZip && args.fullZip), 'Use either --base-zip or --full-zip')
  return args
}

function walkFiles(baseDir, relPrefix = '') {
  if (!fs.existsSync(baseDir)) return []
  const result = []
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const abs = join(baseDir, entry.name)
    if (entry.isSymbolicLink() || fs.lstatSync(abs).isSymbolicLink()) {
      throw new Error(`Refused symlink in patch input: ${abs}`)
    }
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) result.push(...walkFiles(abs, rel))
    else if (entry.isFile()) result.push(rel)
  }
  return result
}

function collectSecrets() {
  const values = [homedir(), homedir().replaceAll('\\', '/'), homedir().replaceAll('\\', '\\\\')]
  for (const dir of [root, superagentDir]) {
    if (!fs.existsSync(dir)) continue
    for (const name of fs.readdirSync(dir).filter(f => /^\.env(\.|$)/.test(f) && f !== '.env.example')) {
      const full = join(dir, name)
      if (!fs.lstatSync(full).isFile()) continue
      for (const [key, value] of Object.entries(parseEnv(fs.readFileSync(full, 'utf8')))) {
        if (/key|password|token|secret|cookie|authorization/i.test(key) && value.length >= 8) values.push(value)
      }
    }
  }
  return [...new Set(values.filter(Boolean))]
}

function isAllowedPatchEntry(rel) {
  if (!rel || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return false
  if (rel.split('/').some(part => !part || part === '.' || part === '..')) return false
  if (/(^|\/)(\.env(\.|$)|\.local-cluster\/data(\/|$)|node_modules(\/|$)|runtime(\/|$)|\.git(\/|$))/i.test(rel)) return false
  return /^(LICENSE|启动AGENTS\.cmd|终止AGENTS\.cmd|使用说明\.txt)$/.test(rel)
    || /^superagent\/(LICENSE|package\.json|cordis\.patch\.yml)$/.test(rel)
    || /^superagent\/\.local-cluster\/app\/[^/]+$/.test(rel)
    || /^superagent\/(scripts|locale|skills|prompts)\/.+$/.test(rel)
}

const appPrefix = 'superagent/.local-cluster/app/'
const bundled = path => path.startsWith('runtime/') || path.startsWith('superagent/node_modules/')

/** Accept one Windows release root only. Never copy a previous app, config, or user data into the new release. */
async function windowsFiles(bytes, lockfileHash) {
  const archive = await JSZip.loadAsync(bytes)
  const pkg = Object.keys(archive.files).find(path => /^([^/]+\/)?superagent\/package\.json$/.test(path))
  assert.ok(pkg, 'Missing Windows package.json')
  const prefix = pkg.slice(0, -'superagent/package.json'.length)
  const files = new Map(), seen = new Set()
  for (const entry of Object.values(archive.files)) {
    if (entry.dir) continue
    const path = entry.name.slice(prefix.length)
    assert.ok(entry.name.startsWith(prefix) && entry.unsafeOriginalName === entry.name &&
      !/[\\:]/.test(entry.name) && !entry.name.split('/').some(p => !p || /[. ]$/.test(p)) &&
      !seen.has(path.toLowerCase()) && (entry.unixPermissions & 0o170000) !== 0o120000,
      `Invalid Windows archive entry: ${entry.name}`)
    seen.add(path.toLowerCase())
    files.set(path, entry)
  }
  assert.ok(files.has('runtime/node.exe') && [...files.keys()].some(path => path.startsWith('superagent/node_modules/')),
    'Windows package is missing runtime or dependencies')
  const lock = files.get('superagent/pnpm-lock.yaml')
  assert.ok(lock && sha256(await lock.async('nodebuffer')) === lockfileHash, 'Windows dependency lockfile mismatch')
  return files
}

async function writeZip(zip, path) {
  await pipeline(zip.generateNodeStream({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } }),
    fs.createWriteStream(path, { flags: 'wx' }))
  return fs.readFileSync(path)
}

async function checkEntries(files, expectedHashes) {
  for (const [rel, hash] of expectedHashes) {
    const entry = files.get(rel)
    assert.ok(entry, `Missing zip entry: ${rel}`)
    assert.equal(sha256(await entry.async('nodebuffer')), hash, `Hash mismatch inside zip for ${rel}`)
  }
}

async function buildWindows(base, appFiles, name, path) {
  const zip = new JSZip(), hashes = new Map()
  function add(rel, bytes) {
    zip.file(`${name}/${rel}`, bytes, { createFolders: false })
    hashes.set(rel, sha256(bytes))
  }
  for (const [rel, bytes] of appFiles) add(rel, bytes)
  for (const rel of ['superagent/pnpm-lock.yaml', 'superagent/pnpm-workspace.yaml']) add(rel, fs.readFileSync(join(root, rel)))
  for (const [rel, entry] of base) {
    if (!bundled(rel)) continue
    // Reuse the compressed payload when supported by JSZip and verify the unpacked bytes again after writing.
    const bytes = await entry.async('nodebuffer')
    zip.file(`${name}/${rel}`, entry._data ?? bytes, { createFolders: false })
    hashes.set(rel, sha256(bytes))
  }
  const bytes = await writeZip(zip, path)
  const files = await windowsFiles(bytes, lockfileSha256)
  assert.equal(files.size, hashes.size, 'Windows zip entry count mismatch')
  await checkEntries(files, hashes)
  return bytes
}

const args = parseArgs(process.argv.slice(2))
const pkg = JSON.parse(fs.readFileSync(join(superagentDir, 'package.json'), 'utf8'))
const version = String(pkg.version ?? '').trim().replace(/^ver/i, '').replace(/^v/i, '')
assert.ok(version, 'superagent/package.json is missing version')
const tag = args.tag ?? `ver${version}`
const tagVersion = tag.replace(/^ver/i, '').replace(/^v/i, '')
assert.equal(tagVersion, version, `Tag ${tag} does not match superagent/package.json version ${version}`)

const lockfilePath = join(superagentDir, 'pnpm-lock.yaml')
assert.ok(fs.existsSync(lockfilePath), 'Missing superagent/pnpm-lock.yaml')
const lockfileSha256 = sha256(fs.readFileSync(lockfilePath))
const runtimeMajor = Number.isInteger(args.runtimeMajor) && args.runtimeMajor > 0
  ? args.runtimeMajor
  : Number.parseInt(process.versions.node.split('.')[0] ?? '22', 10)

const appDir = args.appDir ?? join(superagentDir, '.local-cluster', 'app')
const build = readVerifiedBuild(superagentDir, appDir, version)
const windowsPath = args.baseZip ?? args.fullZip
let windows, fullBytes
if (windowsPath) {
  fullBytes = fs.readFileSync(windowsPath)
  if (args.baseZip) {
    const expected = fs.readFileSync(`${windowsPath}.sha256`, 'utf8').trim().split(/\s+/, 1)[0].toLowerCase()
    assert.equal(sha256(fullBytes), expected, 'Windows base ZIP SHA-256 mismatch')
  }
  windows = await windowsFiles(fullBytes, lockfileSha256)
}

const candidates = [
  'LICENSE',
  '启动AGENTS.cmd',
  '终止AGENTS.cmd',
  'superagent/LICENSE',
  'superagent/package.json',
  'superagent/cordis.patch.yml',
  'superagent/scripts/start-local.ps1',
  'superagent/scripts/stop-local.ps1',
  'superagent/scripts/apply-update.ps1',
  'superagent/scripts/load-input-output-upgrade.mjs',
  'superagent/scripts/release-candidate.mjs',
]

for (const name of build.keys()) candidates.push(appPrefix + name)
if (windows?.has('使用说明.txt')) candidates.push('使用说明.txt')
for (const dir of ['locale', 'skills', 'prompts']) {
  for (const rel of walkFiles(join(superagentDir, dir), `superagent/${dir}`).sort()) {
    candidates.push(rel)
  }
}

const secrets = collectSecrets()
const tokenPattern = /(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{30,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/
const zip = new JSZip()
const expectedHashes = new Map(), appFiles = new Map()

for (const rel of [...new Set(candidates)].sort()) {
  assert.ok(isAllowedPatchEntry(rel), `Disallowed patch path: ${rel}`)
  let bytes
  if (rel.startsWith(appPrefix)) bytes = build.get(rel.slice(appPrefix.length))
  else if (rel === '使用说明.txt') {
    const guide = await windows.get(rel).async('string')
    const major = guide.match(/Node\.js (\d+)\./)?.[1]
    assert.ok(!major || Number(major) === runtimeMajor, 'Windows Node runtime major version mismatch')
    bytes = Buffer.from(args.baseZip ? guide.replaceAll(/ver\d+\.\d+\.\d+/g, `ver${version}`) : guide)
  } else {
    const full = join(root, rel)
    assert.ok(fs.lstatSync(full).isFile(), `Refused non-file patch input: ${rel}`)
    bytes = fs.readFileSync(full)
    if (windows && rel.endsWith('.cmd') && !bytes.includes('runtime;%PATH%')) {
      bytes = Buffer.from(bytes.toString('utf8').replace(/setlocal\r?\n/, 'setlocal\nset "PATH=%~dp0runtime;%PATH%"\n').replace(/\r?\n/g, '\r\n'))
    }
  }
  const text = bytes.toString('utf8')
  for (const secret of secrets) {
    if (text.includes(secret)) throw new Error(`Sensitive local value detected in ${rel}`)
  }
  if (/\.(?:js|mjs|ps1|cmd|json|txt|md|ya?ml)$/.test(rel) && tokenPattern.test(text)) {
    throw new Error(`Potential credential token detected in ${rel}`)
  }
  zip.file(rel, bytes, { createFolders: false })
  appFiles.set(rel, bytes)
  expectedHashes.set(rel, sha256(bytes))
}

if (args.fullZip) {
  for (const rel of windows.keys()) {
    assert.ok(bundled(rel) || expectedHashes.has(rel) || ['superagent/pnpm-lock.yaml', 'superagent/pnpm-workspace.yaml'].includes(rel),
      `Unexpected Windows zip entry: ${rel}`)
  }
  await checkEntries(windows, expectedHashes)
}

const outDir = resolve(args.out ?? join(root, '.artifacts', `update-patch-${tag}`))
fs.mkdirSync(outDir, { recursive: true })
const patchFileName = `AGENTS-${tag}-app-patch.zip`
const patchPath = join(outDir, patchFileName)
const fullName = `AGENTS-${tag}-windows-x64`
if (args.baseZip) {
  args.fullZip = join(outDir, fullName + '.zip')
  fullBytes = await buildWindows(windows, appFiles, fullName, args.fullZip)
  fs.writeFileSync(`${args.fullZip}.sha256`, `${sha256(fullBytes)}  ${basename(args.fullZip)}\n`)
}
const patchBytes = await writeZip(zip, patchPath)
const patchSha256 = sha256(patchBytes)
const checkArchive = await JSZip.loadAsync(patchBytes)
assert.equal(Object.keys(checkArchive.files).length, expectedHashes.size, 'Zip entry count mismatch')
await checkEntries(new Map(Object.entries(checkArchive.files)), expectedHashes)

fs.writeFileSync(`${patchPath}.sha256`, `${patchSha256}  ${patchFileName}\n`)

let fullInfo
if (args.fullZip) {
  const fullFile = basename(args.fullZip)
  fullInfo = {
    file: fullFile,
    url: `https://github.com/${args.repo}/releases/download/${tag}/${fullFile}`,
    sha256: sha256(fullBytes),
    size: fullBytes.length,
  }
}

const manifest = {
  schema: 1,
  version,
  tag,
  lockfile_sha256: lockfileSha256,
  runtime_major: runtimeMajor,
  notes: args.notes,
  published_at: new Date().toISOString(),
  release_url: `https://github.com/${args.repo}/releases/tag/${tag}`,
  patch: {
    file: patchFileName,
    url: `https://github.com/${args.repo}/releases/download/${tag}/${patchFileName}`,
    sha256: patchSha256,
    size: patchBytes.length,
  },
  ...(fullInfo ? { full: fullInfo } : {}),
}

const manifestPath = join(outDir, 'update-manifest.json')
fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)

console.log(JSON.stringify({
  out_dir: outDir,
  build_entries: build.size,
  full_file: fullInfo?.file,
  patch_file: patchFileName,
  patch_bytes: patchBytes.length,
  patch_entries: expectedHashes.size,
  patch_sha256: patchSha256,
  lockfile_sha256: lockfileSha256,
  runtime_major: runtimeMajor,
  manifest: manifestPath,
}, null, 2))
