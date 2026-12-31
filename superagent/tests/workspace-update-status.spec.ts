import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, it } from 'vitest'

// Exercise the shipped function with a real Windows reader that denies deletion.
// Never execute the applier's entry point or start an installation for this test.
it.skipIf(process.platform !== 'win32')('W38 writes status after a transient sharing denial and preserves another run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wi-status-lock-'))
  const probe = join(dir, 'probe.ps1')
  const file = join(dir, 'status.json')
  writeFileSync(file, JSON.stringify({ run_id: 'a', state: 'applying' }))
  writeFileSync(probe, `param([string]$Source, [string]$Path)
$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$ast = [Management.Automation.Language.Parser]::ParseFile($Source, [ref]$null, [ref]$null)
$updatesDir = $projectRoot = Split-Path -Parent $Path
foreach ($name in 'Assert-InstallPath','Write-JsonFile') {
    $function = $ast.Find({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $false)
    . ([scriptblock]::Create($function.Extent.Text))
}
$script:waits = 0
function Start-Sleep([int]$Milliseconds) {
    $script:waits++
    if ($script:waits -gt 80) { throw 'Unbounded retry' }
    Microsoft.PowerShell.Utility\\Start-Sleep -Milliseconds $Milliseconds
    if ($script:waits -eq 7) {
        $reader.Dispose()
        if (([IO.File]::ReadAllText($Path) | ConvertFrom-Json).state -ne 'applying') { throw 'Not atomic' }
    }
}
$reader = [IO.File]::Open($Path, 'Open', 'Read', 'Read')
try {
    Write-JsonFile $Path @{ run_id = 'a'; state = 'stopping' } -ExpectedRun 'a'
} finally { $reader.Dispose() }
if ($script:waits -lt 7 -or ([IO.File]::ReadAllText($Path) | ConvertFrom-Json).state -ne 'stopping') { throw 'Missing status' }
$rejected = $false
try { Write-JsonFile $Path @{ run_id = 'b'; state = 'failed' } -ExpectedRun 'b' }
catch { if ($_.Exception.Message -notmatch 'run ID') { throw }; $rejected = $true }
if (!$rejected) { throw 'Overwrote another run' }
`)
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    probe, resolve('scripts/apply-update.ps1'), file], { windowsHide: true, timeout: 15000, stdio: 'pipe' })
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ run_id: 'a', state: 'stopping' })
}, 20000)
