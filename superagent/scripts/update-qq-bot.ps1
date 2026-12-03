param([string]$BuildDirectory = '.cache\qq-build\app')
$ErrorActionPreference = 'Stop'
$projectDir = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Set-Location -LiteralPath $projectDir
$candidateDir = [IO.Path]::GetFullPath((Join-Path $projectDir $BuildDirectory))
$cacheBoundary = [IO.Path]::GetFullPath((Join-Path $projectDir '.cache')).TrimEnd('\') + '\'
if (!$candidateDir.StartsWith($cacheBoundary, [StringComparison]::OrdinalIgnoreCase)) { throw 'Candidate must stay within the project cache.' }
$liveDir = Join-Path $projectDir '.local-cluster\app'
$entrypoint = Join-Path $liveDir 'local-host.js'
if (!(Test-Path -LiteralPath (Join-Path $candidateDir 'local-host.js')) -or !(Test-Path -LiteralPath $entrypoint)) { throw 'Project host or candidate is missing.' }
$listeners = @(Get-NetTCPConnection -LocalPort 4178 -State Listen)
if ($listeners.Count -ne 1) { throw 'Expected exactly one project listener.' }
$oldPid = $listeners[0].OwningProcess
$process = Get-CimInstance Win32_Process -Filter "ProcessId=$oldPid"
$normalized = $process.CommandLine.Replace('/', '\').ToLowerInvariant()
if (!$normalized.Contains($entrypoint.ToLowerInvariant()) -or [IO.Path]::GetFileName($process.ExecutablePath) -ne 'node.exe') { throw 'Port 4178 does not belong to the expected project host.' }
$nodeBinary = $process.ExecutablePath
& $nodeBinary scripts/check-qq-update.mjs before
if ($LASTEXITCODE -ne 0) { throw 'Host is busy or backup failed; service was not stopped.' }
$appBackup = Join-Path $projectDir ('.cache\qq-app-backup-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
New-Item -ItemType Directory -Path $appBackup | Out-Null
Get-ChildItem -LiteralPath $liveDir -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $appBackup $_.Name) }
$stopped = $false
$launched = $null
try {
    & $nodeBinary scripts/check-qq-update.mjs idle
    if ($LASTEXITCODE -ne 0) { throw 'Host became busy; service was not stopped.' }
    Stop-Process -Id $oldPid
    $stopped = $true
    Wait-Process -Id $oldPid -Timeout 10 -ErrorAction SilentlyContinue
    Get-ChildItem -LiteralPath $candidateDir -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $liveDir $_.Name) -Force }
    $launched = Start-Process -FilePath $nodeBinary -ArgumentList @($entrypoint) -WorkingDirectory $projectDir -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $projectDir '.cache\qq-host.stdout.log') -RedirectStandardError (Join-Path $projectDir '.cache\qq-host.stderr.log')
    $ready = $false
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
        try { $response = Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:4178/' -TimeoutSec 1; if ($response.StatusCode -eq 200 -and ($response.Content.Contains('<title>AGENTS</title>') -or $response.Content.Contains('<title>Agent Cluster'))) { $ready = $true; break } } catch {}
        Start-Sleep -Milliseconds 250
    }
    if (!$ready) { throw 'Updated host did not become ready.' }
    $actual = @(Get-NetTCPConnection -LocalPort 4178 -State Listen)
    if ($actual.Count -ne 1 -or $actual[0].OwningProcess -ne $launched.Id) { throw 'Updated listener ownership differs.' }
    foreach ($file in Get-ChildItem -LiteralPath $candidateDir -File) {
        if ((Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath (Join-Path $liveDir $file.Name)).Hash) { throw ('Artifact differs: ' + $file.Name) }
    }
    & $nodeBinary scripts/check-qq-update.mjs after
    if ($LASTEXITCODE -ne 0) { throw 'Preservation verification failed.' }
    @{ updated = $true; old_pid = $oldPid; pid = $launched.Id; backup = $appBackup } | ConvertTo-Json -Compress
} catch {
    $failure = $_
    if ($stopped) {
        if ($launched -and !$launched.HasExited) { Stop-Process -Id $launched.Id -ErrorAction SilentlyContinue }
        Get-ChildItem -LiteralPath $appBackup -File | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $liveDir $_.Name) -Force }
        Start-Process -FilePath $nodeBinary -ArgumentList @($entrypoint) -WorkingDirectory $projectDir -WindowStyle Hidden `
            -RedirectStandardOutput (Join-Path $projectDir '.cache\qq-rollback.stdout.log') -RedirectStandardError (Join-Path $projectDir '.cache\qq-rollback.stderr.log') | Out-Null
    }
    throw $failure
}
