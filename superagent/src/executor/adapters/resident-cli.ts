import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'
import { condaCliPid } from './environment-process.ts'
import { stopOwnedProcess } from './native-session.ts'
import { missingProcess, NativeExitUnconfirmed, type Resident } from '../../cluster/runtime-pool.ts'

/** Only the transport and verified startup response survive. Never retain a previous turn's callbacks. */
export class ResidentCli implements Resident {
  readonly lines: Interface
  readonly closed: Promise<number | null>
  readonly recoveryPid?: number
  /** Set only after a complete, tool-isolated Codex turn. Reset on every lease. */
  isolatedTurnComplete = false
  sequence = 0
  private dead = false
  private stopping?: Promise<void>
  private readonly off: Array<() => void> = []
  constructor(readonly child: ChildProcessWithoutNullStreams, private readonly guard?: { close(): void | Promise<void> }, private readonly direct = true) {
    // A dead Conda or Docker launcher does not prove the remote or wrapped CLI has exited.
    if (direct) this.recoveryPid = child.pid
    this.lines = createInterface({ input: child.stdout })
    const mark = () => { this.dead = true }
    child.once('exit', mark)
    child.on('error', mark)
    child.stdin.on('error', mark)
    this.lines.once('close', mark)
    this.closed = new Promise(resolve => child.once('close', code => { mark(); resolve(code) }))
  }
  // Keep this separate from recoveryPid: EOF shutdown is only safe for direct launches.
  private inner?: number
  wrappedRecoveryPid() {
    if (this.direct) return
    const pid = condaCliPid(this.child)
    if (pid !== undefined) this.inner = pid
    return pid
  }
  listen(source: NodeJS.EventEmitter, event: string, listener: (...args: any[]) => void) {
    source.on(event, listener)
    this.off.push(() => source.removeListener(event, listener))
  }
  detach() { for (const remove of this.off.splice(0)) remove() }
  healthy() {
    return !this.dead && !this.child.killed && this.child.exitCode === null && this.child.signalCode == null
      && this.child.stdin.writable && !this.child.stdout.destroyed && !this.lines.line
  }
  onIdle(retire: () => void) {
    // An unsolicited frame could be a late reply or a permission request. Never assign it to a future turn.
    this.listen(this.child.stdout, 'data', retire)
    this.listen(this.child, 'exit', retire)
    this.listen(this.child, 'error', retire)
    this.listen(this.lines, 'close', retire)
    this.listen(this.child.stdin, 'error', retire)
    return () => this.detach()
  }
  close() { return this.stopping ??= this.stop() }
  private async stop() {
    this.dead = true
    this.detach()
    this.lines.close()
    // readline.close() pauses the pipe. Drain any final frames without dispatching them.
    this.child.stdout.resume()
    this.child.stderr.resume()
    let timer: NodeJS.Timeout | undefined
    let grace: NodeJS.Timeout | undefined
    const shutdown = async () => {
      // No command tools or wrapped processes. EOF lets the local app server flush and exit
      // without racing concurrent tree termination. A stalled server still gets tree cleanup.
      if (this.isolatedTurnComplete && this.recoveryPid && this.child.stdin.writable) {
        this.child.stdin.end()
        await Promise.race([this.closed, new Promise<void>(resolve => { grace = setTimeout(resolve, 250) })])
      }
      await stopOwnedProcess(this.child)
      await this.closed
      if (this.inner && !missingProcess(this.inner)) throw new NativeExitUnconfirmed()
    }
    try {
      await Promise.race([shutdown(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill('SIGKILL')
          this.child.stdin.destroy(); this.child.stdout.destroy(); this.child.stderr.destroy()
          reject(new NativeExitUnconfirmed(undefined, '原生进程清理超时，无法确认退出，未启动替代进程。'))
        }, 5000)
      })])
    } finally { clearTimeout(grace); clearTimeout(timer); await this.guard?.close() }
  }
}
