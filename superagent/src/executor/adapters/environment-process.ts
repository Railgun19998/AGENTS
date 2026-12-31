/** Launch native runtimes in the approved environment and own only their Docker process group. */
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import koffi from 'koffi'
import type { ProjectEnvironment } from '../../cluster/model.ts'
import { environmentOutput } from '../../cluster/project-environment.ts'
import { resourceExecution } from '../resource-actors.ts'
import { beginResourceOperation, completeResourceOperation, executableStamp } from '../resource-operations.ts'

const cleanup = new WeakMap<ChildProcess, () => Promise<void>>()
const condaLaunches = new WeakMap<ChildProcess, { path: string; token: string; launchedAt: number; binary?: string }>()

/** Windows Conda owns the outer PID. Only its per-launch runner can identify the inner CLI. */
export function condaRuntimeIdentity(child: ChildProcess): { pid: number; startedAt: number } | undefined {
  const launch = condaLaunches.get(child)
  if (!launch || child.killed || child.exitCode != null || child.signalCode != null) return
  try {
    const { path, token, launchedAt } = launch
    const file = lstatSync(path)
    if (!file.isFile() || file.nlink !== 1 || file.size > 160 || realpathSync.native(path) !== path) return
    const fd = openSync(path, 'r')
    try {
      const current = fstatSync(fd)
      if (current.ino !== file.ino || current.dev !== file.dev || current.size !== file.size) return
      const bytes = Buffer.alloc(161)
      if (readSync(fd, bytes) !== file.size) return
      const value = JSON.parse(bytes.toString('utf8', 0, file.size))
      const { pid, startedAt } = value
      if (value.token !== token || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0xffffffff || pid === child.pid
        || !Number.isSafeInteger(startedAt) || startedAt < launchedAt || startedAt > Date.now()) return
      return { pid, startedAt }
    } finally { closeSync(fd) }
  } catch { return undefined }
}

/** Metadata for the exact launch and a live, matching CLI image are both required. */
export function condaCliPid(child: ChildProcess): number | undefined {
  const binary = condaLaunches.get(child)?.binary
  if (!binary) return
  const identity = condaRuntimeIdentity(child)
  if (!identity) return
  try {
    const kernel = koffi.load('kernel32.dll')
    const open = kernel.func('intptr_t __stdcall OpenProcess(uint32_t, int, uint32_t)')
    const image = kernel.func('int __stdcall QueryFullProcessImageNameW(intptr_t, uint32_t, void *, void *)')
    const close = kernel.func('int __stdcall CloseHandle(intptr_t)')
    const handle = open(0x1000, 0, identity.pid) // PROCESS_QUERY_LIMITED_INFORMATION
    if (!handle) return
    try {
      const buffer = Buffer.alloc(65536), length = Buffer.alloc(4)
      length.writeUInt32LE(buffer.length / 2)
      if (!image(handle, 0, buffer, length)) return
      const actual = buffer.toString('utf16le', 0, 2 * length.readUInt32LE())
      const expected = realpathSync.native(binary)
      if (realpathSync.native(actual).toLowerCase() !== expected.toLowerCase()) return
      const times = kernel.func('int __stdcall GetProcessTimes(intptr_t, void *, void *, void *, void *)')
      const born = Buffer.alloc(8)
      if (!times(handle, born, Buffer.alloc(8), Buffer.alloc(8), Buffer.alloc(8))) return
      const start = Number(born.readBigUInt64LE() / 10000n) - 11644473600000
      if (start >= identity.startedAt - 20 && start <= Date.now() + 20) return identity.pid
    } finally { close(handle) }
  } catch { /* An unavailable or ambiguous process identity must not make the lease reclaimable. */ }
}

export function spawnEnvironment(binary: string, args: string[], options: SpawnOptionsWithoutStdio, environment?: ProjectEnvironment): ChildProcessWithoutNullStreams {
  if (!environment || environment.kind === 'local') return spawn(binary, args, options) as ChildProcessWithoutNullStreams
  if (environment.kind === 'conda') {
    if (process.platform !== 'win32') return spawn(environment.executable,
      ['run', '--prefix', environment.prefix, '--no-capture-output', binary, ...args], options) as ChildProcessWithoutNullStreams
    // Conda's Windows batch wrapper cannot safely round-trip long Unicode/JSON CLI arguments.
    // Activate through Conda, then let an owned Node process pass the exact argv without a shell.
    const base = resolve('.local-cluster/conda-launch'); mkdirSync(base, { recursive: true })
    const directory = mkdtempSync(join(base, 'session-')), runner = join(directory, 'run.cjs'), payload = join(directory, 'argv.json')
    const cli = isAbsolute(binary) && /^(codex|agy|claude)\.exe$/i.test(basename(binary)) ? binary : undefined
    const token = cli || args.includes('acp') ? randomUUID() : undefined
    writeFileSync(payload, JSON.stringify({ binary, args }), { encoding: 'utf8', mode: 0o600 })
    writeFileSync(runner, `const {spawn}=require('node:child_process');const {readFileSync}=require('node:fs');
const {binary,args}=JSON.parse(readFileSync(process.argv[2],'utf8'));
const token=${JSON.stringify(token)},startedAt=Date.now();
const child=spawn(binary,args,{stdio:'inherit',windowsHide:true,env:process.env});
if(token)child.once('spawn',()=>{try{
  require('node:fs').writeFileSync(require('node:path').join(__dirname,'runtime.json'),
    JSON.stringify({token,pid:child.pid,startedAt}),{flag:'wx',mode:0o600});
}catch{}});
child.once('error',()=>{process.stderr.write('Environment runtime could not start.\\n');process.exitCode=127});
child.once('close',code=>{process.exitCode=Number.isInteger(code)?code:1});
`, { encoding: 'utf8', mode: 0o600 })
    const launchedAt = Date.now()
    const child = spawn(environment.executable,
      ['run', '--prefix', environment.prefix, '--no-capture-output', process.execPath, runner, payload], options)
    if (token) condaLaunches.set(child, { path: join(directory, 'runtime.json'), token, launchedAt, binary: cli })
    cleanup.set(child, async () => { if (dirname(directory) === base) rmSync(directory, { recursive: true, force: true }) })
    return child as ChildProcessWithoutNullStreams
  }
  const execution = randomUUID()
  const marker = `/tmp/agents-${execution}.pid`
  const target = resourceExecution()
  const identity = { kind: 'docker' as const, target: environment.container_id, mount: environment.directory, execution,
    executableStamp: target ? executableStamp(environment.executable) : undefined }
  const token = target && beginResourceOperation(target.store, target.id, identity)
  const child = spawn(environment.executable, ['exec', '-i', '--workdir', environment.directory, environment.container_id,
    'setsid', 'sh', '-c', 'umask 077; set -C; export AGENTS_EXECUTION="$2"; ' +
    'born=$(cut -d " " -f 22 /proc/$$/stat) && test -n "$born" && echo "$$ $born" > "$1" || exit 126; shift 2; exec "$@"',
    'sh', marker, execution, binary, ...args], options)
  cleanup.set(child, async () => {
    await environmentOutput(environment.executable, ['exec', environment.container_id, 'sh', '-c',
      // Never terminate a reused group, a process selected only by a writable file or a shared service.
      'test -f "$1" && test ! -L "$1" && read -r p born < "$1" || exit 1; ' +
      'case "$p" in ""|*[!0-9]*) exit 1;; esac; test "$p" -gt 1 || exit 1; ' +
      'ours() { test "$(cut -d " " -f 22 /proc/$p/stat)" = "$born" && ' +
      'tr "\\000" "\\n" < /proc/$p/environ | grep -Fqx "AGENTS_EXECUTION=$2"; }; ' +
      'if test -d /proc/$p; then ours "$1" "$2" || exit 1; kill -TERM "-$p" 2>/dev/null; sleep 0.2; ' +
      'if test -d /proc/$p; then ours "$1" "$2" || exit 1; kill -KILL "-$p" 2>/dev/null; sleep 0.2; fi; fi; ' +
      'test -r /proc/self/stat || exit 1; for file in /proc/[0-9]*/stat; do ' +
      'record=$(cat "$file") || { test ! -e "$file" && continue; exit 1; }; ' +
      'group=$(printf "%s" "${record##*) }" | cut -d " " -f 3); test -n "$group" && test "$group" != "$p" || exit 1; done; ' +
      'rm -f -- "$1"', 'sh', marker, execution])
    if (target && token) completeResourceOperation(target.store, target.id, token, identity, 'exited')
  })
  return child as ChildProcessWithoutNullStreams
}
export async function cleanupEnvironmentProcess(child: ChildProcess): Promise<void> {
  condaLaunches.delete(child)
  const stop = cleanup.get(child)
  if (stop) { cleanup.delete(child); await stop() }
}
/** Bounded metadata output from the same approved environment as the runtime. */
export async function captureEnvironment(binary: string, args: string[], options: SpawnOptionsWithoutStdio & { timeout: number; signal: AbortSignal }, environment?: ProjectEnvironment): Promise<{ stdout: string }> {
  options.signal.throwIfAborted()
  const child = spawnEnvironment(binary, args, { ...options, signal: undefined, stdio: ['pipe', 'pipe', 'pipe'] }, environment)
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()))
  let reject!: (error: Error) => void, bytes = 0
  const chunks: Buffer[] = []
  const output = new Promise<{ stdout: string }>((yes, no) => {
    reject = no
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes > 256 * 1024) no(new Error('Runtime metadata output limit'))
      else chunks.push(chunk)
    })
    child.once('error', no)
    child.once('close', code => code === 0 ? yes({ stdout: Buffer.concat(chunks).toString('utf8') }) : no(new Error('Runtime metadata command failed')))
  })
  const abort = () => reject(new Error('Runtime metadata cancelled'))
  options.signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, options.timeout)
  child.stderr.resume(); child.stdin.end()
  try { if (options.signal.aborted) abort(); return await output }
  finally {
    clearTimeout(timer); options.signal.removeEventListener('abort', abort)
    // Use the existing owner cleanup without a static import cycle.
    const { stopOwnedProcess } = await import('./native-session.ts')
    await stopOwnedProcess(child); await closed
  }
}
export function condaShellCommand(environment: Extract<ProjectEnvironment, { kind: 'conda' }>, command: string): string {
  const quote = (value: string) => `'${value.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''")}'`
  const args = ['run', '--prefix', environment.prefix, '--no-capture-output',
    ...process.platform === 'win32' ? ['powershell.exe', '-NoLogo', '-NoProfile', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')] : ['sh', '-c', command]]
  return `${process.platform === 'win32' ? '& ' : ''}${[environment.executable, ...args].map(quote).join(' ')}${process.platform === 'win32' ? '; exit $LASTEXITCODE' : ''}`
}
