/** The Windows app is built by two parallel tsdown targets sharing a flat output directory. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const manifestName = 'build-manifest.json'
const required = ['local-host.js', 'local-ui.js', 'document-worker.js', 'dsh-worker.js', 'pdf-worker.js']
const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** Independent of the checkout path and timestamps. Changing a source within a version requires a rebuild. */
export function inputDigest(root: string) {
  const inputs = ['package.json', 'pnpm-lock.yaml', 'tsconfig.json', 'tsdown.local.config.ts', 'scripts/build-manifest.ts']
  function walk(dir: string) {
    for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
      const name = `${dir}/${entry.name}`
      if (entry.isDirectory()) walk(name)
      else if (entry.isFile()) inputs.push(name)
      else throw new Error(`Invalid build input: ${name}`)
    }
  }
  walk('src')
  return sha256(JSON.stringify(inputs.sort().map(name => [name, sha256(readFileSync(join(root, name)))])))
}

interface BuildManifest {
  schema: 1
  version: string
  inputs_sha256: string
  files: Record<string, string>
}

function verifyFiles(dir: string, manifest: BuildManifest, names: string[]) {
  const expected = Object.keys(manifest.files).sort()
  for (const entry of required) assert.ok(expected.includes(entry), `Missing required build entry: ${entry}`)
  assert.deepEqual(names.sort(), expected, 'Build file set differs from manifest. Run local:build before packaging.')
  const files = new Map<string, Buffer>()
  const seen = new Set<string>()
  for (const name of expected) {
    assert.ok(/^[\w-][\w.-]*$/.test(name) && !name.endsWith('.') && !seen.has(name.toLowerCase()),
      `Invalid or duplicate build path: ${name}`)
    seen.add(name.toLowerCase())
    const path = join(dir, name)
    assert.ok(lstatSync(path).isFile(), `Refused non-file build entry: ${name}`)
    const bytes = readFileSync(path)
    assert.equal(sha256(bytes), manifest.files[name], `Build SHA-256 mismatch: ${name}`)
    if (name === 'local-host.js' || name === 'local-ui.js') {
      assert.equal(bytes.toString('utf8', 0, 100).split('\n', 1)[0]?.trim(), `/* AGENTS build ${manifest.version} */`,
        `${name} does not match ver${manifest.version}. Rebuild before packaging.`)
    }
    files.set(name, bytes)
  }
  return files
}

/** Bind the manifest to bundler output, never to an arbitrary directory supplied at packaging time. */
export function writeBuildManifest(dir: string, version: string, inputs: string, outputs: Map<string, string | Uint8Array>) {
  const files = Object.fromEntries([...outputs.keys()].sort().map(name => [name, sha256(outputs.get(name)!)]))
  const manifest: BuildManifest = { schema: 1, version, inputs_sha256: inputs, files }
  verifyFiles(dir, manifest, readdirSync(dir).filter(name => name !== manifestName))
  writeFileSync(join(dir, manifestName), JSON.stringify(manifest, null, 2) + '\n')
}

/** Return exactly the bytes verified here, including the manifest itself, for both archives. */
export function readVerifiedBuild(root: string, dir: string, version: string) {
  assert.ok(lstatSync(dir).isDirectory(), 'Refused redirected build directory')
  const names = readdirSync(dir)
  const path = join(dir, manifestName)
  assert.ok(names.includes(manifestName) && lstatSync(path).isFile(), `Missing ${manifestName}. Run local:build before packaging.`)
  const bytes = readFileSync(path)
  const manifest: BuildManifest = JSON.parse(bytes.toString('utf8'))
  assert.equal(manifest.schema, 1, 'Unsupported AGENTS build manifest')
  assert.equal(manifest.version, version, 'Build manifest version mismatch')
  assert.equal(manifest.inputs_sha256, inputDigest(root), 'Build inputs changed. Rebuild before packaging.')
  const files = verifyFiles(dir, manifest, names.filter(name => name !== manifestName))
  files.set(manifestName, bytes)
  return files
}
