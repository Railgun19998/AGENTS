/** Bounded container command tool; the command string is passed only to the selected container's shell. */
import { spawnEnvironment } from './environment-process.ts'
import { stopOwnedProcess, type NativeSession } from './native-session.ts'
import { verifyEnvironment } from '../../cluster/project-environment.ts'

export async function containerCommand(session: NativeSession, command: string, timeout: number, signal: AbortSignal) {
  if (session.environment?.kind !== 'docker') throw new Error('没有选择 Docker 容器')
  signal.throwIfAborted()
  await verifyEnvironment(session.environment, session.directory, session.read_only, session.network_access, signal)
  signal.throwIfAborted()
  const child = spawnEnvironment('sh', ['-c', command], { cwd: session.directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }, session.environment)
  let stdout = Buffer.alloc(0), stderr = Buffer.alloc(0), timedOut = false, failure: Error | undefined, stopping: Promise<void> | undefined
  child.stdin.on('error', () => { failure = new Error('Docker 命令输入连接已断开，未改用本机执行。') }); child.stdin.end()
  const append = (previous: Buffer, value: Buffer) => Buffer.concat([previous, value]).subarray(-32768)
  child.stdout.on('data', (value: Buffer) => { stdout = append(stdout, value) })
  child.stderr.on('data', (value: Buffer) => { stderr = append(stderr, value) })
  child.once('error', () => { failure = new Error('Docker 命令无法启动，未改用本机执行。') })
  const closed = new Promise<number | null>(resolve => child.once('close', resolve))
  const stop = () => { stopping ??= stopOwnedProcess(child); void stopping.catch(() => { failure = new Error('容器进程退出尚未确认，请检查容器；没有重跑。') }) }
  const timer = setTimeout(() => { timedOut = true; stop() }, timeout)
  signal.addEventListener('abort', stop, { once: true }); if (signal.aborted) stop()
  try {
    const exitCode = await closed
    await (stopping ?? stopOwnedProcess(child))
    if (failure) throw failure
    return { exitCode, stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8'), timedOut, aborted: signal.aborted,
      environment: 'docker', container_id: session.environment.container_id, cwd: session.environment.directory }
  } finally { clearTimeout(timer); signal.removeEventListener('abort', stop) }
}
