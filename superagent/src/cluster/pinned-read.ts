import { isAbsolute, relative, sep } from 'node:path'
import type { NativeSession } from '../executor/adapters/native-session.ts'
import type { PlanningProbe } from './planning-probe.ts'
import { ProbeDenied } from './planning-read-error.ts'
import { approvalDecision } from './operation-scope.ts'

/** A private copy cannot acquire a second root. An original-project read
 * may request one specific external file from its live owner. */
export function ownerFileScope(session: NativeSession) {
  return process.platform === 'win32' && session.read_only && !session.isolated_workspace &&
    !session.peer_answer && !!session.assertWork && session.environment?.kind !== 'docker' &&
    (!!session.review_read || approvalDecision(session.file_permission_mode, 'external') === 'approve')
}

/** Serialize just the approval cards, keeping each file pinned until its own
 * terminal result. No path, content or decision is inherited by another call. */
export function makePinnedRead(session: NativeSession, check: () => void, limit?: 'api') {
  const mode = session.file_permission_mode ?? session.permission_mode
  const directory = session.directory
  let queue = Promise.resolve()
  return async (probe: PlanningProbe, absolute: string, signal: AbortSignal, first = 1, last?: number, byteOffset?: number) => {
    const owner = session.review_read
    const delta = relative(directory, absolute)
    const external = isAbsolute(delta) || delta === '..' || delta.startsWith('..' + sep)
    const live = () => {
      signal.throwIfAborted()
      check()
      if (session.directory !== directory || !probe.boundTo(directory) ||
          session.review_read !== owner || (session.file_permission_mode ?? session.permission_mode) !== mode)
        throw new ProbeDenied('authorization')
      if (external && !ownerFileScope(session)) throw new ProbeDenied('scope')
    }
    live()
    const policy = mode === 'auto' || mode === 'full' ? mode : owner ? true : undefined
    const lock = probe.authorizeNativeText(absolute, first, last, true, 'read', policy, limit)
    try {
      const review = lock.review
      if (lock.external !== external) throw new ProbeDenied('scope')
      if (review) {
        if (!owner) throw new ProbeDenied('review_unavailable')
        const approval = queue.then(async () => {
          live()
          if (!review.validate()) throw new ProbeDenied('authorization')
          const { path, reason } = review
          const answer = await owner({ path, reason, first, last, byteOffset }, signal)
          live()
          if (answer === 'reject') throw new ProbeDenied('user_rejected')
          if (answer !== 'approve') throw new ProbeDenied('review_unavailable')
          if (!review.approve()) throw new ProbeDenied('authorization')
        })
        queue = approval.catch(() => {})
        signal.addEventListener('abort', lock.close, { once: true })
        try { await approval }
        finally { signal.removeEventListener('abort', lock.close) }
      }
      live()
      if (!lock.validate()) throw new ProbeDenied('authorization')
      return lock
    } catch (error) {
      lock.close()
      throw error
    }
  }
}
