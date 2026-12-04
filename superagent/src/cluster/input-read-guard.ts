/** Windows original-input handles allow concurrent reads and refuse writes/deletes until the turn ends. */
import { spawn } from 'node:child_process'
import { stopOwnedProcess } from '../executor/adapters/native-session.ts'
const script = String.raw`$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
$handles=[Collections.Generic.List[IO.FileStream]]::new()
try {
  $request=[Console]::ReadLine() | ConvertFrom-Json
  foreach($file in $request.files) {
    $stream=[IO.FileStream]::new($file.path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    $handles.Add($stream)
    $hash=[Security.Cryptography.SHA256]::Create()
    try { $digest=[BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-','').ToLowerInvariant() } finally { $hash.Dispose() }
    if($digest -ne $file.sha256 -or $stream.Length -ne $file.bytes) { throw 'hash_mismatch' }
  }
  [Console]::WriteLine('{"ok":true}')
  [Console]::ReadLine() | Out-Null
} catch {
  $errorCode='denied'; $e=$_.Exception
  while($e.InnerException) { $e=$e.InnerException }
  if($e.Message -eq 'hash_mismatch') { $errorCode='hash_mismatch' }
  elseif(($e.HResult -band 65535) -in 32,33) { $errorCode='file_locked' }
  [Console]::WriteLine('{"error":"'+$errorCode+'"}')
  exit 1
} finally { foreach($stream in $handles) { $stream.Dispose() } }
`
export async function guardInputs(files: { path: string; sha256: string; bytes: number }[], signal: AbortSignal, lost?: () => void): Promise<() => Promise<void>> {
  signal.throwIfAborted()
  if (!files.length || process.platform !== 'win32') return async () => {}
  if (files.length > 128) throw new Error('budget_exhausted: 单次原件读取保护最多128个文件')
  const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  child.stdin.on('error', () => {})
  let closing = false, ready = false
  child.once('close', () => { if (ready && !closing) lost?.() })
  const close = async () => { closing = true; signal.removeEventListener('abort', abort); await stopOwnedProcess(child) }
  const abort = () => { void close() }
  signal.addEventListener('abort', abort, { once: true })
  try {
    await new Promise<void>((yes, no) => {
      let text = '', settled = false
      const timer = setTimeout(() => finish(new Error('budget_exhausted: 原件保护准备超时')), 120000)
      const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); error ? no(error) : yes() }
      child.once('error', () => finish(new Error('verified_read_unavailable: 原件只读保护无法启动')))
      child.once('close', () => finish(new Error(signal.aborted ? 'cancelled: 原件读取已取消' : 'verified_read_unavailable: 原件保护提前结束')))
      child.stdout.on('data', chunk => {
        text += chunk.toString('utf8')
        if (text.includes('\n')) { try { const value = JSON.parse(text.trim()); finish(value.ok ? undefined : new Error(`${value.error}: 原件保护失败，尚未传入模型`)) } catch { finish(new Error('verified_read_unavailable: 原件保护回执无效')) } }
      })
      child.stdin.write(JSON.stringify({ files }) + '\n')
      if (signal.aborted) abort()
    })
    signal.throwIfAborted(); ready = true; return close
  } catch (error) { await close(); throw error }
}
