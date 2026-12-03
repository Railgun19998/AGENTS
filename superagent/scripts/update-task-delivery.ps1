param()
$ErrorActionPreference = 'Stop'
$projectDir = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Set-Location -LiteralPath $projectDir
$candidateDir = Join-Path $projectDir '.cache\delivery-build\app'
$liveDir = Join-Path $projectDir '.local-cluster\app'
$entrypoint = Join-Path $liveDir 'local-host.js'
if (!(Test-Path -LiteralPath (Join-Path $candidateDir 'local-host.js'))) { throw 'Candidate build missing.' }
$listeners = @(Get-NetTCPConnection -LocalPort 4178 -State Listen)
if ($listeners.Count -ne 1) { throw 'Expected exactly one local project listener.' }
$oldPid = $listeners[0].OwningProcess
$process = Get-CimInstance Win32_Process -Filter "ProcessId=$oldPid"
if (!$process.CommandLine.Replace('/', '\').ToLowerInvariant().Contains($entrypoint.ToLowerInvariant()) -or [IO.Path]::GetFileName($process.ExecutablePath) -ne 'node.exe') { throw 'Listener is not the expected project host.' }
$nodeBinary = $process.ExecutablePath
& $nodeBinary scripts/check-task-delivery-update.mjs before
if ($LASTEXITCODE -ne 0) { throw 'Host is busy or backup failed; service was not stopped.' }
$record = Get-Content -LiteralPath '.cache/task-delivery-host-before.json' -Raw | ConvertFrom-Json
$appBackup = Join-Path $record.backup 'app'
$stopped = $false
$launched = $null
try {
    & $nodeBinary scripts/check-task-delivery-update.mjs idle
    if ($LASTEXITCODE -ne 0) { throw 'Host became busy; service was not stopped.' }
    Stop-Process -Id $oldPid
    $stopped = $true
    Wait-Process -Id $oldPid -Timeout 10 -ErrorAction SilentlyContinue
    Get-ChildItem -LiteralPath $candidateDir -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $liveDir $_.Name) -Force }
    $launched = Start-Process -FilePath $nodeBinary -ArgumentList @($entrypoint) -WorkingDirectory $projectDir -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $projectDir '.cache\task-delivery-host.out.log') -RedirectStandardError (Join-Path $projectDir '.cache\task-delivery-host.err.log')
    $ready = $false
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        try { $response = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:4178/' -TimeoutSec 1; if ($response.StatusCode -eq 200 -and ($response.Content.Contains('<title>AGENTS</title>') -or $response.Content.Contains('<title>Agent Cluster'))) { $ready = $true; break } } catch {}
        Start-Sleep -Milliseconds 250
    }
    if (!$ready) { throw 'Updated host did not become ready.' }
    & $nodeBinary scripts/check-task-delivery-update.mjs after
    if ($LASTEXITCODE -ne 0) { throw 'Preservation audit failed.' }
} catch {
    $failure = $_
    if ($stopped) {
        if ($launched -and !$launched.HasExited) { Stop-Process -Id $launched.Id -ErrorAction SilentlyContinue }
        Get-ChildItem -LiteralPath $appBackup -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $liveDir $_.Name) -Force }
        Start-Process -FilePath $nodeBinary -ArgumentList @($entrypoint) -WorkingDirectory $projectDir -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $projectDir '.cache\task-delivery-rollback.out.log') -RedirectStandardError (Join-Path $projectDir '.cache\task-delivery-rollback.err.log') | Out-Null
    }
    throw $failure
}
