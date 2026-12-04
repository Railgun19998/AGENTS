/** Windows FileShare.Read protects the SAME handle during hashing and streaming. No snapshots. */
import { spawn } from 'node:child_process'
import { Transform, type Readable } from 'node:stream'
import { ClusterError } from './model.ts'

// Paths arrive as JSON on stdin, never interpolated into a command. The first stdout line is a bounded receipt.
const script = String.raw`$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
public static class AgentsStableOutput {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr GetStdHandle(int kind);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool WriteFile(IntPtr handle, IntPtr data, uint size, out uint written, IntPtr overlapped);
  public static void Write(byte[] data, int size) {
    var pinned = GCHandle.Alloc(data, GCHandleType.Pinned);
    try { int offset = 0; while (offset < size) {
      uint written;
      if (!WriteFile(GetStdHandle(-11), IntPtr.Add(pinned.AddrOfPinnedObject(), offset), (uint)(size-offset), out written, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
      if (written == 0) throw new IOException("Output closed");
      offset += (int)written;
    } } finally { pinned.Free(); }
  }
}
'@
$stream = $null
$sent = $false
try {
  $request = [Console]::ReadLine() | ConvertFrom-Json
  $stream = [IO.FileStream]::new($request.path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read, 131072, [IO.FileOptions]::SequentialScan)
  $hash = [Security.Cryptography.SHA256]::Create()
  try { $digest = [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() } finally { $hash.Dispose() }
  if ($digest -ne $request.sha256 -or $stream.Length -ne $request.bytes) { throw [InvalidOperationException]::new('hash_mismatch') }
  $stream.Position = 0
  $header = [Text.Encoding]::UTF8.GetBytes('{"ok":true}' + [char]10)
  [AgentsStableOutput]::Write($header, $header.Length)
  $sent = $true
  $buffer = [byte[]]::new(16384)
  while (($count = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) { [AgentsStableOutput]::Write($buffer, $count) }
  # Retain the sharing protection until the HTTP consumer finishes or cancels.
  [Console]::ReadLine() | Out-Null
} catch {
  if ($sent) { exit 1 }
  $exception = $_.Exception
  while ($exception.InnerException) { $exception = $exception.InnerException }
  $code = 'denied'
  if ($exception.Message -eq 'hash_mismatch') { $code = 'hash_mismatch' }
  elseif (($exception.HResult -band 65535) -in 32,33) { $code = 'file_locked' }
  elseif ($exception -is [IO.FileNotFoundException] -or $exception -is [IO.DirectoryNotFoundException]) { $code = 'not_found' }
  $header = [Text.Encoding]::UTF8.GetBytes('{"error":"' + $code + '"}' + [char]10)
  [AgentsStableOutput]::Write($header, $header.Length)
  exit 1
} finally { if ($stream) { $stream.Dispose() } }
`
const messages: Record<string, string> = { hash_mismatch: '磁盘文件已变更，当前内容未沿用旧验收。', file_locked: '文件被其他程序占用，请关闭对应编辑或占用后重试。',
  not_found: '原路径文件已移除。', denied: '当前权限不允许读取此文件。', cancelled: '本次读取已取消。', verified_read_unavailable: '当前环境无法保证稳定读取已验收版本。' }
export interface StableRead { stream: Readable; close(): Promise<void> }
let activeReads = 0
export async function stableRead(path: string, expected: { sha256: string; bytes: number }, signal?: AbortSignal): Promise<StableRead> {
  if (process.platform !== 'win32') throw new ClusterError(409, 'verified_read_unavailable', messages.verified_read_unavailable!)
  signal?.throwIfAborted()
  if (activeReads >= 4) throw new ClusterError(409, 'read_busy', '正在核验或下载的文件较多，请稍后重试。')
  activeReads++
  const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  let transferred = 0
  const output = new Transform({ highWaterMark: 128 * 1024,
    transform(chunk: Buffer, _encoding, done) {
      transferred += chunk.length; done(transferred > expected.bytes ? new Error('File transfer length mismatch') : null, chunk)
      if (transferred === expected.bytes) { child.stdout.unpipe(output); output.end() }
    },
    flush(done) { done(transferred === expected.bytes ? undefined : new Error(`File transfer length mismatch: ${transferred}/${expected.bytes}`)) } })
  // A failure may arrive between the receipt and attachment of the HTTP pipeline.
  output.on('error', () => {})
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
  let finished = false
  const close = async () => {
    if (!finished) { finished = true; child.kill(); child.stdout.destroy(); output.destroy(); await exited; activeReads-- }
    signal?.removeEventListener('abort', abort); await exited
  }
  const abort = () => { void close() }
  signal?.addEventListener('abort', abort, { once: true })
  child.stdin.on('error', () => {})
  child.stdin.write(JSON.stringify({ path, sha256: expected.sha256, bytes: expected.bytes }) + '\n')
  try {
    await new Promise<void>((resolve, reject) => {
      let buffer: Buffer = Buffer.alloc(0)
      const fail = (code = 'verified_read_unavailable') => { cleanup(); reject(new ClusterError(code === 'not_found' ? 404 : 409, code, messages[code] ?? messages.denied!)) }
      const timer = setTimeout(() => fail(), 120000)
      const onAbort = () => fail('cancelled')
      const onError = () => fail()
      const onEnd = () => fail(signal?.aborted ? 'cancelled' : undefined)
      const cleanup = () => { clearTimeout(timer); child.stdout.off('data', data); child.stdout.off('end', onEnd); child.off('error', onError); signal?.removeEventListener('abort', onAbort) }
      const data = (chunk: Buffer) => {
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk
        const newline = buffer.indexOf(10)
        if (newline < 0) { if (buffer.length > 4096) fail(); return }
        child.stdout.pause(); cleanup()
        try {
          const receipt = JSON.parse(buffer.subarray(0, newline).toString('utf8')) as { ok?: boolean; error?: string }
          if (!receipt.ok) { fail(receipt.error); return }
          const rest = buffer.subarray(newline + 1)
          // Attach a bounded consumer BEFORE yielding the receipt. ChildProcess may otherwise drain
          // stdout on exit before the HTTP caller has attached its own consumer.
          if (rest.length) output.write(rest)
          if (transferred < expected.bytes) child.stdout.pipe(output)
          else if (!expected.bytes) output.end()
          resolve()
        } catch { fail() }
      }
      child.once('error', onError); child.stdout.once('end', onEnd); child.stdout.on('data', data); signal?.addEventListener('abort', onAbort, { once: true })
    })
    child.stdout.once('error', error => output.destroy(error))
    child.once('error', error => output.destroy(error))
    child.once('exit', code => { if (code && !finished) output.destroy(new Error('Stable file transfer failed')) })
    return { stream: output, close }
  } catch (error) { await close(); throw error }
}
