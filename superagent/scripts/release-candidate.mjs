/** Capture the live tree BEFORE creating a candidate; never seal an old candidate against a new baseline. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

export const releaseTree = directory => Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile()).map(entry => {
    const file = join(entry.parentPath, entry.name)
    return [relative(directory, file).replaceAll('\\', '/'), createHash('sha256').update(readFileSync(file)).digest('hex')]
  }).sort(([a], [b]) => a.localeCompare(b)))

export function verifyReleaseCandidate(app, candidate) {
  const path = join(dirname(candidate), 'release.json')
  assert.ok(existsSync(path), 'Release manifest missing; recreate the candidate from the current app')
  const release = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(release.version, 1, 'Unsupported release manifest')
  assert.deepEqual(releaseTree(app), release.source_app, 'Live app changed after candidate creation; recreate the candidate')
  assert.deepEqual(releaseTree(candidate), release.candidate, 'Candidate changed after verification; recreate and verify it')
  return release
}

export function sealReleaseCandidate(app, candidate, sourceApp) {
  assert.deepEqual(releaseTree(app), sourceApp, 'Live app changed while creating the candidate; recreate it')
  const release = { version: 1, source_app: sourceApp, candidate: releaseTree(candidate) }
  writeFileSync(join(dirname(candidate), 'release.json'), JSON.stringify(release, null, 2))
  return verifyReleaseCandidate(app, candidate)
}
