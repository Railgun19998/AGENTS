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
    else if (flag === '--runtime-major') args.runtimeMajor = Number.parseInt(next(), 10)
    else if (flag === '--help' || flag === '-h') {
      console.log('Usage: node tools/pack-update-patch.mjs [--tag verX.Y.Z] [--out dir] [--repo owner/name] [--notes text | --notes-file path] [--full-zip path] [--runtime-major 22]')
      process.exit(0)
    } else throw new Error(`Unknown argument: ${flag}`)
  }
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

const appDir = join(superagentDir, '.local-cluster', 'app')
assert.ok(fs.existsSync(join(appDir, 'local-host.js')) && fs.existsSync(join(appDir, 'local-ui.js')),
  'Missing compiled app files in superagent/.local-cluster/app. Run "pnpm local:build" in superagent/ first.')
for (const entry of ['local-host.js', 'local-ui.js']) {
  const firstLine = fs.readFileSync(join(appDir, entry), 'utf8').split('\n', 1)[0].trim()
  assert.equal(firstLine, `/* AGENTS build ${version} */`, `${entry} does not match ver${version}. Rebuild before packaging.`)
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

for (const name of fs.readdirSync(appDir).sort()) {
  if (name.endsWith('.js')) candidates.push(`superagent/.local-cluster/app/${name}`)
}
for (const dir of ['locale', 'skills', 'prompts']) {
  for (const rel of walkFiles(join(superagentDir, dir), `superagent/${dir}`).sort()) {
    candidates.push(rel)
  }
}

const secrets = collectSecrets()
const tokenPattern = /(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{30,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/
const zip = new JSZip()
const expectedHashes = new Map()

for (const rel of [...new Set(candidates)].sort()) {
  const full = join(root, rel)
  if (!fs.existsSync(full)) continue
  assert.ok(!fs.lstatSync(full).isSymbolicLink(), `Refused symlink: ${rel}`)
  assert.ok(isAllowedPatchEntry(rel), `Disallowed patch path: ${rel}`)
  const bytes = fs.readFileSync(full)
  const text = bytes.toString('utf8')
  for (const secret of secrets) {
    if (text.includes(secret)) throw new Error(`Sensitive local value detected in ${rel}`)
  }
  if (/\.(?:js|mjs|ps1|cmd|json|txt|md|ya?ml)$/.test(rel) && tokenPattern.test(text)) {
    throw new Error(`Potential credential token detected in ${rel}`)
  }
  zip.file(rel, bytes, { createFolders: false })
  expectedHashes.set(rel, sha256(bytes))
}

const outDir = resolve(args.out ?? join(root, '.artifacts', `update-patch-${tag}`))
fs.mkdirSync(outDir, { recursive: true })
const patchFileName = `AGENTS-${tag}-app-patch.zip`
const patchPath = join(outDir, patchFileName)
if (fs.existsSync(patchPath)) fs.rmSync(patchPath, { force: true })

await pipeline(
  zip.generateNodeStream({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } }),
  fs.createWriteStream(patchPath, { flags: 'wx' }),
)

const patchBytes = fs.readFileSync(patchPath)
const patchSha256 = sha256(patchBytes)
const checkArchive = await JSZip.loadAsync(patchBytes)
assert.equal(Object.keys(checkArchive.files).length, expectedHashes.size, 'Zip entry count mismatch')
for (const [rel, entry] of Object.entries(checkArchive.files)) {
  const extracted = await entry.async('nodebuffer')
  assert.equal(sha256(extracted), expectedHashes.get(rel), `Hash mismatch inside zip for ${rel}`)
}

fs.writeFileSync(`${patchPath}.sha256`, `${patchSha256}  ${patchFileName}\n`)

let fullInfo
if (args.fullZip) {
  assert.ok(fs.existsSync(args.fullZip), `Full zip not found: ${args.fullZip}`)
  const fullBytes = fs.readFileSync(args.fullZip)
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
  patch_file: patchFileName,
  patch_bytes: patchBytes.length,
  patch_entries: expectedHashes.size,
  patch_sha256: patchSha256,
  lockfile_sha256: lockfileSha256,
  runtime_major: runtimeMajor,
  manifest: manifestPath,
}, null, 2))
