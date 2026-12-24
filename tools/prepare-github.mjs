/** Offline source export. Never initializes Git, creates commits or uploads files. */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseEnv } from 'node:util'
import { homedir } from 'node:os'

const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
// Use --batch 2026-12-01-090000 to retain earlier exports and published repositories.
let check = false, batch
for (let index = 2; index < process.argv.length; index++) {
  const argument = process.argv[index]
  if (argument === '--check') check = true
  else if (argument === '--batch' && batch === undefined) {
    batch = process.argv[++index]
    if (!batch || !/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(batch)) throw new Error('Invalid batch name.')
  } else throw new Error('Only --check and --batch NAME are supported.')
}
const exportsRoot = join(root, '.github-upload')
const outputParent = batch ? join(exportsRoot, batch) : exportsRoot
const output = join(outputParent, 'AGENTS')
const sha256 = content => createHash('sha256').update(content).digest('hex')
const topFiles = ['README.md', '\u5f00\u53d1\u6587\u6863.md', '\u9879\u76ee\u4ecb\u7ecd.md', '\u542f\u52a8AGENTS.cmd', 'LICENSE', '.gitignore',
  '\u7ec8\u6b62AGENTS.cmd', 'docs/model-integration.md', 'tools/prepare-github.mjs', 'tools/pack-update-patch.mjs']
const implementationFiles = ['.gitignore', '.env.example', 'LICENSE', 'README.md', 'SETUP.md', 'package.json',
  'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml', 'tsconfig.json', 'tsdown.config.ts',
  'tsdown.local.config.ts', 'vitest.config.ts'].map(file => `superagent/${file}`)
const sourceDirectories = ['src', 'tests', 'docs', 'scripts', 'prompts', 'skills', 'locale', 'examples']
const blockedPart = /^(?:\.git|\.cache|\.local-cluster|\.artifacts|\.pnpm-store|node_modules|lib|dist|build|coverage|logs|backups|\.codex|\.claude|\.gemini|\.agy|\.antigravity|\.config|\.aws|\.ssh)$/i
const blockedFile = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.git-credentials|auth\.json|credentials\.json|tokens?\.json|cookies\.json|storage-?state\.json)$|\.(?:sqlite(?:-.*)?|db(?:-.*)?|log|bak|tmp|pem|key|p12|pfx|tsbuildinfo)$/i
const forbidden = file => file.split('/').some(part => blockedPart.test(part)
  || (blockedFile.test(part) && part !== '.env.example'))

function walk(base, directory = '') {
  if (lstatSync(join(base, directory)).isSymbolicLink()) throw new Error('Symlink refused in source or output directory.')
  return readdirSync(join(base, directory), { withFileTypes: true }).flatMap(entry => {
    const file = directory ? `${directory}/${entry.name}` : entry.name
    if (entry.isSymbolicLink()) throw new Error(`Symlink refused: ${file}`)
    return entry.isDirectory() ? walk(base, file) : entry.isFile() ? [file] : []
  })
}

// Exact, reviewed dummy values from existing tests. A new credential in tests is not exempt.
const fixtureHashes = {
  'superagent/tests/cluster-configuration.spec.ts': ['033f33ce40fd5a8f245c3f74ebd291d11a0fcd58b19c51fecb6f7eb990da3e04', '76e5a6d39739c385ad26baeb230e288ac0e1cf0b4f9e9708d3d87101f1be165c'],
  'superagent/tests/panel-cluster.spec.tsx': ['000a0d75f14a97533a7178c4a6bf4cec4b2cf83fe8a34ddcf1acd26aa1071e38'],
  'superagent/tests/project-memory.spec.ts': ['88c422f1b12a98b674e05d90c90ae5cf1aa81fa4d9a2628f21513097f5066080'],
  'superagent/tests/provider-orchestrator.spec.ts': ['d2292cbf3591a0aee309d9b188c595f8dc93e29f7d2e954f639ff2f11595ef77'],
  'superagent/tests/planning-probe.spec.ts': ['3631b5f17840df1cb0575b3708c982cf0ad5f89a00a1b1af1dcdf21f75b9a1cf'],
  'superagent/tests/planning-web.spec.ts': ['3631b5f17840df1cb0575b3708c982cf0ad5f89a00a1b1af1dcdf21f75b9a1cf'],
}
const secrets = []
for (const directory of [root, join(root, 'superagent')]) {
  for (const name of readdirSync(directory).filter(name => /^\.env(?:\..*)?$/.test(name) && name !== '.env.example')) {
    const file = join(directory, name)
    if (lstatSync(file).isSymbolicLink()) throw new Error('Symlink refused in local secret configuration.')
    if (!lstatSync(file).isFile()) continue
    for (const [key, value] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
      if (/key|token|password|secret|cookie|authorization/i.test(key) && value.length >= 8) secrets.push(value)
    }
  }
}
const findings = [], fixtures = [], transformed = []
function scan(file, content) {
  if (forbidden(file)) findings.push({ file, rule: 'forbidden-path' })
  if (content.includes(0)) findings.push({ file, rule: 'unexpected-binary-file' })
  const text = content.toString('utf8')
  const normalizedPaths = text.replaceAll('\\\\', '\\').replaceAll('\\', '/').toLowerCase()
  if (normalizedPaths.includes(homedir().replaceAll('\\', '/').toLowerCase())) {
    findings.push({ file, rule: 'local-user-profile-path' })
  }
  for (const secret of new Set(secrets)) {
    if (text.includes(secret)) findings.push({ file, rule: 'matches-local-secret' })
  }
  const patterns = {
    'credential-token': /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,}|sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/g,
    'private-key': /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    'bearer-literal': /\bBearer[ \t]+([A-Za-z0-9._~+/-]{20,})/g,
    'jwt-literal': /\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{16,}/g,
  }
  for (const [rule, pattern] of Object.entries(patterns)) {
    for (const match of text.matchAll(pattern)) {
      const value = match[1] ?? match[0], line = text.slice(0, match.index).split('\n').length
      const detail = { file, line, rule }
      if (fixtureHashes[file]?.includes(sha256(value))) fixtures.push(detail)
      else findings.push(detail)
    }
  }
  if (file.endsWith('/.env.example') && Object.values(parseEnv(text)).some(Boolean)) {
    findings.push({ file, rule: 'nonempty-env-template' })
  }
}

// Reject redirected output parents before any write or recursive removal.
for (const directory of [exportsRoot, outputParent, output]) {
  if (existsSync(directory) && (lstatSync(directory).isSymbolicLink() || realpathSync(directory) !== directory)) {
    throw new Error('Output directory must be a real directory inside this project.')
  }
}
const entries = new Map()
if (check) {
  for (const file of walk(output)) entries.set(file, readFileSync(join(output, file)))
} else {
  const files = [...topFiles, ...implementationFiles, ...sourceDirectories.flatMap(directory =>
    walk(join(root, 'superagent', directory)).map(file => `superagent/${directory}/${file}`))]
  for (const file of [...new Set(files)].sort()) {
    if (forbidden(file)) throw new Error(`Unexpected private/generated file in source allowlist: ${file}`)
    const source = join(root, file)
    if (lstatSync(source).isSymbolicLink()) throw new Error(`Symlink refused: ${file}`)
    let content = readFileSync(source)
    if (file.endsWith('.md')) {
      const original = content.toString('utf8')
      // Local acceptance evidence is intentionally excluded, so remove links to it in the export only.
      const text = original.replace(/\[([^\]]+)\]\(([^)\s]*\.cache\/[^)\s]*)\)/g,
        '$1 (local evidence excluded from source export)')
        .split(root).join('<PROJECT_ROOT>')
        .split(root.replaceAll('\\', '/')).join('<PROJECT_ROOT>')
        .split(homedir()).join('%USERPROFILE%')
      if (text !== original) { transformed.push(file); content = Buffer.from(text) }
    }
    entries.set(file, content)
  }
}
for (const [file, content] of entries) scan(file, content)
if (findings.length) {
  console.error(JSON.stringify({ status: 'blocked', findings }, null, 2))
  process.exit(1)
}
const files = [...entries].sort(([a], [b]) => a.localeCompare(b)).map(([path, content]) =>
  ({ path, bytes: content.length, sha256: sha256(content) }))
if (check) {
  const previous = JSON.parse(readFileSync(join(outputParent, 'manifest.json'), 'utf8'))
  if (JSON.stringify(previous.files) !== JSON.stringify(files)) throw new Error('Export differs from its reviewed manifest. Regenerate and review before upload.')
} else {
  const expectedOutput = batch ? join('.github-upload', batch, 'AGENTS') : join('.github-upload', 'AGENTS')
  if (relative(root, output) !== expectedOutput) throw new Error('Unsafe output path.')
  if (existsSync(output)) {
    if (!existsSync(join(outputParent, 'manifest.json')) || existsSync(join(output, '.git'))) {
      throw new Error('Refusing to replace unrecognized output or an initialized repository.')
    }
    rmSync(output, { recursive: true })
  }
  mkdirSync(output, { recursive: true })
  for (const [file, content] of entries) {
    mkdirSync(dirname(join(output, file)), { recursive: true })
    writeFileSync(join(output, file), content)
  }
  const report = { status: 'prepared-locally-not-uploaded', files: files.length,
    bytes: files.reduce((total, file) => total + file.bytes, 0), known_secret_values_checked: new Set(secrets).size,
    blocked_findings: 0, reviewed_fixture_matches: fixtures, transformed_markdown: transformed,
    excluded: ['Git history', 'dotenv secrets', 'CLI login state', 'databases', 'logs and caches', 'dependencies', 'build outputs'],
    scope: 'Known local dotenv secrets and common credential patterns; not an exhaustive credential detector.' }
  writeFileSync(join(outputParent, 'manifest.json'), JSON.stringify({ generated_at: new Date().toISOString(), files }, null, 2) + '\n')
  writeFileSync(join(outputParent, 'scan-report.json'), JSON.stringify(report, null, 2) + '\n')
  writeFileSync(join(outputParent, 'file-list.txt'), files.map(file => file.path).join('\n') + '\n')
  writeFileSync(join(outputParent, 'SHA256SUMS.txt'), files.map(file => `${file.sha256}  ${file.path}`).join('\n') + '\n')
}
console.log(JSON.stringify({ status: check ? 'verified' : 'prepared', files: files.length,
  bytes: files.reduce((total, file) => total + file.bytes, 0), findings: 0, reviewed_fixture_matches: fixtures.length,
  output: relative(root, output).replaceAll('\\', '/'), uploaded: false }, null, 2))
