/** The host owns Git. A linked worktree exposes only its gitfile inside the
 * command grant. Keep that file readable, but never writable or replaceable. */
import type { ChildProcess } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { fileObjectId } from '../../cluster/file-storage.ts'
import { pin } from '../../cluster/workspace-handles.ts'
import type { NativeSession } from './native-session.ts'

export function executionGit(session?: NativeSession) {
  if (!session?.isolated_workspace) return
  session.assertWork?.()
  const marker = join(session.directory, '.git')
  const stat = lstatSync(marker, { throwIfNoEntry: false })
  if (session.resourceBoundary !== 'workspace' || session.direct_workspace || !stat?.isFile() ||
      stat.nlink !== 1 || !session.resource || session.environment?.kind === 'docker')
    throw new Error('无法保护工作树的 Git 登记文件，未启动。')
  const id = fileObjectId(marker)
  return {
    id,
    hold() {
      const lock = pin(marker, id, false, false)
      try {
        // The host checks the registered backlink, index and common directory.
        // DSH workers additionally validate the command through their host IPC.
        session.assertWork?.()
        return lock
      } catch (error) { lock.close(); throw error }
    },
  }
}

/** Suppress incidental writes during native CLI status probes. The OS sandbox,
 * not these defaults, keeps the private and shared Git directories read-only.
 * DSH merges env onto a scrubbed parent and uses undefined as a deletion. */
export function gitProbeEnvironment(env: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const output = { ...env }
  for (const key of [...Object.keys(process.env), ...Object.keys(env)]) {
    if (/^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG(?:_.*)?|EXEC_PATH)$/i.test(key))
      output[key] = undefined
  }
  return { ...output, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false',
    GIT_CONFIG_KEY_1: 'core.hooksPath', GIT_CONFIG_VALUE_1: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_KEY_2: 'maintenance.auto', GIT_CONFIG_VALUE_2: 'false' }
}

/** A warm transport still owns its process after a single turn has ended. */
export function spawnWithGitGuard<T extends ChildProcess>(git: ReturnType<typeof executionGit>, env: NodeJS.ProcessEnv,
  start: (environment: NodeJS.ProcessEnv) => T) {
  if (!git) return start(env)
  const held = git.hold()
  try {
    const child = start(gitProbeEnvironment(env))
    child.once('close', held.close)
    return child
  } catch (error) { held.close(); throw error }
}
