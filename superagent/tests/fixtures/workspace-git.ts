/** Synthetic repositories only. No parent repository, global config or user hooks. */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Store } from '../../src/app/store.ts'
import { canonical } from '../../src/cluster/file-storage.ts'
import { approveProjectGit, executionPolicy, previewProjectGit } from '../../src/cluster/workspace-git.ts'

function fixtureGit(root: string) {
  const binary = process.platform === 'win32' ? resolve(process.env.ProgramFiles!, 'Git/cmd/git.exe') : '/usr/bin/git'
  const empty = process.platform === 'win32' ? 'NUL' : '/dev/null'
  const run = (...args: string[]) => execFileSync(binary, ['--no-optional-locks', '--literal-pathspecs',
    '-c', 'core.hooksPath=' + empty, '-c', 'core.autocrlf=false', '-c', 'core.longpaths=true', '-c', 'user.email=local@invalid',
    '-c', 'user.name=AGENTS', ...args], { cwd: root, windowsHide: true, encoding: 'utf8',
    env: { SystemRoot: process.env.SystemRoot, GIT_CONFIG_GLOBAL: empty, GIT_CONFIG_NOSYSTEM: '1', GIT_ALLOW_PROTOCOL: '' } }).trim()
  return run
}

/** A real linked checkout for native adapter tests without a dispatcher. */
export function createFixtureWorktree(parent: string): string {
  const root = join(parent, 'fixture-source'), directory = join(parent, 'tree')
  mkdirSync(root)
  const run = fixtureGit(root)
  run('init', '--quiet', '--template=', '--', '.')
  if (canonical(run('rev-parse', '--show-toplevel')) !== canonical(root)) throw new Error('Fixture checkout mismatch')
  run('commit', '--quiet', '--allow-empty', '-m', 'Synthetic checkout')
  run('worktree', 'add', '--quiet', '--detach', '--', directory, 'HEAD')
  return directory
}

export function initializeFixtureGit(store: Store, root: string, projectId: string, owner: string, files: string[] = []): string {
  const current = store.cluster.projects.get(projectId)
  if (!current) store.cluster.projects.add({ id: projectId, name: 'Git fixture', owner, created_at: new Date().toISOString(), working_directory: root })
  else if (current.owner !== owner || !current.working_directory || canonical(current.working_directory) !== canonical(root))
    throw new Error('Fixture project mismatch')
  const prior = executionPolicy(store, projectId)
  if (prior) return prior.authorization
  const run = fixtureGit(root)
  if (!lstatSync(root).isDirectory()) throw new Error('Fixture directory required')
  if (!existsSync(join(root, '.git'))) {
    run('init', '--quiet', '--template=', '--', '.')
    if (canonical(run('rev-parse', '--show-toplevel')) !== canonical(root)) throw new Error('Fixture checkout mismatch')
    if (files.length) run('add', '--', ...files)
    run('commit', '--quiet', '--allow-empty', '-m', 'Synthetic fixture')
  }
  const actor = { actor: owner, idempotency_key: randomUUID() }
  const request = { action: 'manage' as const, expected_version: current?.version ?? 1, files: [] }
  const { basis } = previewProjectGit(store, projectId, request, actor)
  approveProjectGit(store, projectId, { ...request, approved: true, basis }, actor)
  return executionPolicy(store, projectId)!.authorization
}
