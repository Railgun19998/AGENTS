param(
    [Parameter(Mandatory = $true)]
    [string]$JobFile
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$startCmdName = "$([char]0x542F)$([char]0x52A8)AGENTS.cmd"
$stopCmdName = "$([char]0x7EC8)$([char]0x6B62)AGENTS.cmd"

function Write-JsonFile {
    param([string]$Path, [object]$Data)
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $json = $Data | ConvertTo-Json -Depth 8
    $temp = $Path + '.' + [guid]::NewGuid().ToString() + '.tmp'
    [System.IO.File]::WriteAllText($temp, $json, $utf8NoBom)
    for ($attempt = 0; ; $attempt++) {
        try {
            if ([System.IO.File]::Exists($Path)) {
                # Windows PowerShell converts ordinary $null into an empty path here.
                [System.IO.File]::Replace($temp, $Path, [System.Management.Automation.Language.NullString]::Value)
            } else {
                [System.IO.File]::Move($temp, $Path)
            }
            return
        } catch {
            if ($attempt -ge 5) { throw }
            Start-Sleep -Milliseconds 80
        }
    }
}

function Normalize-Version {
    param([string]$Value)
    if (-not $Value) { return '' }
    return ($Value.Trim() -replace '^(?i)ver', '' -replace '^(?i)v', '')
}

function Test-AllowedPatchEntry {
    param([string]$EntryPath)
    $normalized = $EntryPath.Replace('\', '/')
    if (-not $normalized -or $normalized.StartsWith('/') -or $normalized -match '^[A-Za-z]:') { return $false }
    $parts = $normalized.Split('/')
    foreach ($part in $parts) {
        if (-not $part -or $part -eq '.' -or $part -eq '..') { return $false }
    }
    if ($normalized -match '(?i)(^|/)(\.env(\.|$)|\.local-cluster/data(/|$)|node_modules(/|$)|runtime(/|$)|\.git(/|$))') {
        return $false
    }
    if ($normalized -match '^(LICENSE|\u542f\u52a8AGENTS\.cmd|\u7ec8\u6b62AGENTS\.cmd|\u4f7f\u7528\u8bf4\u660e\.txt)$') { return $true }
    if ($normalized -match '^superagent/(LICENSE|package\.json|cordis\.patch\.yml)$') { return $true }
    if ($normalized -match '^superagent/\.local-cluster/app/[^/]+$') { return $true }
    if ($normalized -match '^superagent/(scripts|locale|skills|prompts)/.+$') { return $true }
    return $false
}

function Test-PortOpen {
    param([int]$Port)
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $iar = $client.BeginConnect('127.0.0.1', $Port, $null, $null)
        $connected = $iar.AsyncWaitHandle.WaitOne(400)
        if ($connected -and $client.Connected) {
            $client.EndConnect($iar)
            return $true
        }
        return $false
    } catch {
        return $false
    } finally {
        $client.Dispose()
    }
}

function Start-UpdateHost {
    param([string]$Label, [string]$LaunchId)
    $env:CLUSTER_LOCAL_PORT = [string]$port
    $env:CLUSTER_LOCAL_DATA_DIR = $dataDir
    $env:CLUSTER_LOCAL_UPDATE_RUN = $LaunchId
    # A pipeline or Start-Process -Wait can wait for the long-lived Node descendant.
    # Start in a separate window and wait only for the launcher process handle.
    $arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $startScript +
        '" -NoBrowser -Port ' + $port + ' -DataDirectory "' + $dataDir.TrimEnd('\') + '"'
    $launcher = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList $arguments -WindowStyle Hidden -PassThru
    try {
        if (-not $launcher.WaitForExit(70000)) {
            $launcher.Kill()
            throw "$Label failed to start (launcher timed out)."
        }
        if ($launcher.ExitCode -ne 0) {
            throw "$Label failed to start (exit code $($launcher.ExitCode))."
        }
    } finally {
        $launcher.Dispose()
    }
}

function Assert-RunningVersion {
    param([int]$Port, [string]$ExpectedVersion)
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    $url = "http://127.0.0.1:$Port/orchestrator/api/app-update"
    while ($timer.Elapsed.TotalSeconds -lt 25) {
        try {
            $resp = Invoke-WebRequest -UseBasicParsing -Uri $url -Headers @{ 'x-orchestrator-request' = '1' } -TimeoutSec 3 -MaximumRedirection 0
            if ($resp.StatusCode -eq 200) {
                $body = $resp.Content | ConvertFrom-Json
                if ((Normalize-Version ([string]$body.current_version)) -eq $ExpectedVersion -and
                    (!$runId -or $body.last_update.run_id -eq $runId)) { return }
            }
        } catch {}
        Start-Sleep -Milliseconds 500
    }
    throw "Host ver$ExpectedVersion did not pass health verification on port $Port."
}

function Stop-UpdateCandidate {
    param([int]$Port, [string]$Entrypoint, [string]$DataDirectory, [string]$LaunchId)
    if (-not (Test-PortOpen -Port $Port)) { return }
    # A newly occupied port may belong to another instance, even at the same install path.
    $url = "http://127.0.0.1:$Port/orchestrator/api/local-instance"
    $headers = @{ 'x-orchestrator-request' = '1' }
    $instance = Invoke-RestMethod -UseBasicParsing -Uri $url -Headers $headers -TimeoutSec 5 -MaximumRedirection 0
    if (!$LaunchId -or $instance.update_run -ne $LaunchId -or $instance.port -ne $Port -or !$instance.nonce -or
        $instance.entrypoint -ne $Entrypoint -or !$instance.data_dir -or $instance.data_dir.TrimEnd('\') -ne $DataDirectory.TrimEnd('\')) {
        throw "Port $Port is not owned by this update. Refusing to stop or overwrite the running host."
    }
    $process = Get-Process -Id $instance.pid
    $null = $process.Handle
    $headers['x-agents-instance'] = $instance.nonce
    $headers['x-agents-action'] = 'stop'
    $reply = Invoke-RestMethod -UseBasicParsing -Method Post -Uri $url -Headers $headers -TimeoutSec 15 -MaximumRedirection 0
    if ($reply.idle -ne $true -or $reply.pid -ne $instance.pid -or !$process.WaitForExit(10000) -or (Test-PortOpen -Port $Port)) {
        throw "Could not confirm the update candidate exited on port $Port."
    }
}

function Write-UpdateStatus {
    param([string]$StatusFile, [string]$State, [string]$FromVersion, [string]$TargetVersion, [string]$Message = '', [string]$ErrorText = '', [string]$BackupDir = '')
    $payload = [ordered]@{
        state          = $State
        from_version   = $FromVersion
        target_version = $TargetVersion
        at             = (Get-Date).ToUniversalTime().ToString('o')
    }
    if ($Message) { $payload.message = $Message }
    if ($ErrorText) { $payload.error = $ErrorText }
    if ($BackupDir) { $payload.backup_dir = $BackupDir }
    if ($runId) { $payload.run_id = $runId }
    Write-JsonFile -Path $StatusFile -Data $payload
}

if (-not (Test-Path -LiteralPath $JobFile -PathType Leaf)) {
    throw "Update job file not found: $JobFile"
}

$job = [System.IO.File]::ReadAllText($JobFile, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
$port = [int]$job.port
$projectRoot = [System.IO.Path]::GetFullPath([string]$job.project_root)
$superagentDir = [System.IO.Path]::GetFullPath([string]$job.superagent_dir)
$dataDir = [System.IO.Path]::GetFullPath([string]$job.data_dir)
$patchZip = [System.IO.Path]::GetFullPath([string]$job.patch_zip)
$expectedHash = ([string]$job.patch_sha256).ToLowerInvariant()
$fromVersion = Normalize-Version ([string]$job.from_version)
$targetVersion = Normalize-Version ([string]$job.target_version)
$statusFile = [System.IO.Path]::GetFullPath([string]$job.status_file)
$backupDir = [System.IO.Path]::GetFullPath([string]$job.backup_dir)
$stagingDir = [System.IO.Path]::GetFullPath([string]$job.staging_dir)
$updatesDir = [System.IO.Path]::GetFullPath([string]$job.updates_dir)
$startScript = if ($job.PSObject.Properties['start_script'] -and $job.start_script) { [string]$job.start_script } else { Join-Path $superagentDir 'scripts\start-local.ps1' }
$entrypoint = Join-Path $superagentDir '.local-cluster\app\local-host.js'
$appDir = Join-Path $superagentDir '.local-cluster\app'
$runId = [string]$job.run_id
$readyFile = Join-Path $stagingDir 'ready.json'
$proceedFile = Join-Path $stagingDir 'proceed.json'
$handedOff = $false

$mutex = New-Object System.Threading.Mutex($false, "Local\AGENTS.Updater.$port")
$locked = $false
$modified = $false
$canRestartOriginal = $false
$launchId = [guid]::NewGuid().ToString()
$addedFiles = New-Object System.Collections.Generic.List[string]
$backedUpApp = $false

try {
    try { $locked = $mutex.WaitOne(15000) }
    catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) {
        throw 'Another AGENTS update is already running.'
    }

    if ($job.schema -ge 2 -and !$runId) { throw 'Missing update run ID.' }
    if (-not (Test-Path -LiteralPath $patchZip -PathType Leaf)) {
        throw "Patch archive missing: $patchZip"
    }
    $actualHash = (Get-FileHash -LiteralPath $patchZip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
        throw "Patch SHA-256 mismatch (expected $expectedHash, got $actualHash)."
    }

    $extractDir = Join-Path $stagingDir 'extracted'
    if (Test-Path -LiteralPath $extractDir) {
        Remove-Item -LiteralPath $extractDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $extractDir -Force | Out-Null

    $extractedEntries = New-Object System.Collections.Generic.List[string]
    $archive = [System.IO.Compression.ZipFile]::OpenRead($patchZip)
    try {
        foreach ($entry in $archive.Entries) {
            $rel = $entry.FullName.Replace('\', '/')
            if ($rel.EndsWith('/')) { continue }
            if (-not (Test-AllowedPatchEntry $rel)) {
                throw "Refused disallowed patch entry: $rel"
            }
            $dest = [System.IO.Path]::GetFullPath((Join-Path $extractDir ($rel -replace '/', '\')))
            if (-not $dest.StartsWith($extractDir + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
                throw "Path traversal detected in patch entry: $rel"
            }
            $destParent = Split-Path -Parent $dest
            if (-not (Test-Path -LiteralPath $destParent)) {
                New-Item -ItemType Directory -Path $destParent -Force | Out-Null
            }
            [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $dest, $true)
            $extractedEntries.Add($rel)
        }
    } finally {
        $archive.Dispose()
    }

    if ($extractedEntries.Count -eq 0) {
        throw 'Patch archive contains no installable files.'
    }

    if ($runId) {
        if (-not (Test-Path -LiteralPath $startScript -PathType Leaf)) { throw 'Missing host launcher.' }
        Write-JsonFile -Path $readyFile -Data @{ run_id = $runId; pid = $PID; state = 'ready' }
        $ackTimer = [System.Diagnostics.Stopwatch]::StartNew()
        while (-not [System.IO.File]::Exists($proceedFile)) {
            if ($ackTimer.Elapsed.TotalSeconds -ge 15) { throw 'Missing host handoff confirmation.' }
            Start-Sleep -Milliseconds 80
        }
        $ack = [System.IO.File]::ReadAllText($proceedFile, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($ack.run_id -ne $runId) { throw 'Invalid host handoff confirmation.' }
    }
    $handedOff = $true
    Write-UpdateStatus -StatusFile $statusFile -State 'stopping' -FromVersion $fromVersion -TargetVersion $targetVersion -Message 'Waiting for host exit.'

    # The originating host closes its own listener. Never kill a reused PID or a new owner of the port.
    $hostPid = if ($job.PSObject.Properties['host_pid'] -and $job.host_pid) { [int]$job.host_pid } else { 0 }
    if ($hostPid -gt 0) {
        $proc = Get-Process -Id $hostPid -ErrorAction SilentlyContinue
        if ($proc) {
            try {
                # Keep one process handle. Never stop a PID or install after the grace period.
                if (!$proc.WaitForExit(60000)) {
                    Write-UpdateStatus -StatusFile $statusFile -State 'stopping' -FromVersion $fromVersion -TargetVersion $targetVersion -Message 'Installation cancelled. Waiting for the original host to exit before recovery.'
                    if (!$proc.WaitForExit(60000)) {
                        throw "The original host did not exit within 120 seconds. No process was stopped. Check the host before restarting."
                    }
                    $canRestartOriginal = $true
                    throw "The original host exceeded the 60 second installation deadline."
                }
            } finally { $proc.Dispose() }
        }
        $canRestartOriginal = $true
    }
    if (Test-PortOpen -Port $port) {
        throw "Port $port is occupied after shutdown. The running host and installation were left untouched."
    }

    Write-UpdateStatus -StatusFile $statusFile -State 'installing' -FromVersion $fromVersion -TargetVersion $targetVersion -Message 'Backing up data and installing patch files.'

    $backupDataDir = Join-Path $backupDir 'data'
    $backupFilesDir = Join-Path $backupDir 'files'
    New-Item -ItemType Directory -Path $backupDataDir -Force | Out-Null
    New-Item -ItemType Directory -Path $backupFilesDir -Force | Out-Null

    foreach ($dbName in @('orchestrator.sqlite', 'orchestrator.sqlite-wal', 'orchestrator.sqlite-shm')) {
        $dbFile = Join-Path $dataDir $dbName
        if (Test-Path -LiteralPath $dbFile -PathType Leaf) {
            Copy-Item -LiteralPath $dbFile -Destination (Join-Path $backupDataDir $dbName) -Force
        }
    }

    $hasAppFiles = $false
    foreach ($rel in $extractedEntries) {
        if ($rel.StartsWith('superagent/.local-cluster/app/')) {
            $hasAppFiles = $true
            break
        }
    }

    if ($hasAppFiles -and (Test-Path -LiteralPath $appDir -PathType Container)) {
        $appBackup = Join-Path $backupFilesDir 'superagent\.local-cluster\app'
        New-Item -ItemType Directory -Path (Split-Path -Parent $appBackup) -Force | Out-Null
        Copy-Item -LiteralPath $appDir -Destination $appBackup -Recurse -Force
        $backedUpApp = $true
    }

    foreach ($rel in $extractedEntries) {
        if ($rel.StartsWith('superagent/.local-cluster/app/')) { continue }
        $winRel = $rel -replace '/', '\'
        $target = Join-Path $projectRoot $winRel
        if (Test-Path -LiteralPath $target -PathType Leaf) {
            $backupTarget = Join-Path $backupFilesDir $winRel
            $backupParent = Split-Path -Parent $backupTarget
            if (-not (Test-Path -LiteralPath $backupParent)) {
                New-Item -ItemType Directory -Path $backupParent -Force | Out-Null
            }
            Copy-Item -LiteralPath $target -Destination $backupTarget -Force
        } else {
            $addedFiles.Add($target)
        }
    }

    $modified = $true
    $hasBundledRuntime = Test-Path -LiteralPath (Join-Path $projectRoot 'runtime\node.exe') -PathType Leaf

    if ($hasAppFiles) {
        if (Test-Path -LiteralPath $appDir -PathType Container) {
            Get-ChildItem -LiteralPath $appDir -File -ErrorAction SilentlyContinue | Remove-Item -Force
        } else {
            New-Item -ItemType Directory -Path $appDir -Force | Out-Null
        }
    }

    foreach ($rel in $extractedEntries) {
        $winRel = $rel -replace '/', '\'
        $src = Join-Path $extractDir $winRel
        $dst = Join-Path $projectRoot $winRel
        $dstParent = Split-Path -Parent $dst
        if (-not (Test-Path -LiteralPath $dstParent)) {
            New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
        }
        if ($hasBundledRuntime -and ($rel -eq $startCmdName -or $rel -eq $stopCmdName)) {
            $cmdText = [System.IO.File]::ReadAllText($src, [System.Text.Encoding]::UTF8)
            if ($cmdText -notmatch 'runtime;%PATH%') {
                $cmdText = [regex]::Replace($cmdText, 'setlocal\r?\n', "setlocal`r`nset `"PATH=%~dp0runtime;%PATH%`"`r`n", 1)
            }
            $cmdText = $cmdText -replace '\r?\n', "`r`n"
            [System.IO.File]::WriteAllText($dst, $cmdText, $utf8NoBom)
        } else {
            Copy-Item -LiteralPath $src -Destination $dst -Force
        }
    }

    Write-UpdateStatus -StatusFile $statusFile -State 'verifying' -FromVersion $fromVersion -TargetVersion $targetVersion -Message 'Starting updated host and verifying health.' -BackupDir $backupDir

    if ($hasBundledRuntime) {
        $env:PATH = (Join-Path $projectRoot 'runtime') + ';' + $env:PATH
    }
    Start-UpdateHost -Label 'New version' -LaunchId $launchId
    Assert-RunningVersion -Port $port -ExpectedVersion $targetVersion

    Write-UpdateStatus -StatusFile $statusFile -State 'succeeded' -FromVersion $fromVersion -TargetVersion $targetVersion -Message "Updated to ver$targetVersion" -BackupDir $backupDir

    try {
        if (Test-Path -LiteralPath $stagingDir) {
            Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
        }
        $backupsRoot = Join-Path $updatesDir 'backups'
        if (Test-Path -LiteralPath $backupsRoot -PathType Container) {
            $oldBackups = Get-ChildItem -LiteralPath $backupsRoot -Directory | Sort-Object LastWriteTime -Descending | Select-Object -Skip 3
            foreach ($old in $oldBackups) {
                Remove-Item -LiteralPath $old.FullName -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    } catch {}
} catch {
    $failureMessage = $_.Exception.Message
    [Console]::Error.WriteLine($failureMessage)
    if ($runId -and -not $handedOff) {
        # The host still owns status.json until it explicitly hands off this run.
        Write-JsonFile -Path $readyFile -Data @{ run_id = $runId; pid = $PID; state = 'failed'; error = $failureMessage }
    } elseif ($modified) {
        try {
            Stop-UpdateCandidate -Port $port -Entrypoint $entrypoint -DataDirectory $dataDir -LaunchId $launchId
            foreach ($added in $addedFiles) {
                if (Test-Path -LiteralPath $added -PathType Leaf) {
                    Remove-Item -LiteralPath $added -Force -ErrorAction SilentlyContinue
                }
            }
            $backupFilesDir = Join-Path $backupDir 'files'
            if ($backedUpApp) {
                $appBackup = Join-Path $backupFilesDir 'superagent\.local-cluster\app'
                if (Test-Path -LiteralPath $appDir -PathType Container) {
                    Get-ChildItem -LiteralPath $appDir -File -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
                }
                if (Test-Path -LiteralPath $appBackup -PathType Container) {
                    Get-ChildItem -LiteralPath $appBackup -Force | ForEach-Object {
                        Copy-Item -LiteralPath $_.FullName -Destination $appDir -Recurse -Force
                    }
                }
            }
            if (Test-Path -LiteralPath $backupFilesDir -PathType Container) {
                $filesToRestore = Get-ChildItem -LiteralPath $backupFilesDir -File -Recurse
                foreach ($file in $filesToRestore) {
                    $relPath = $file.FullName.Substring($backupFilesDir.Length + 1)
                    if ($relPath.StartsWith('superagent\.local-cluster\app\', [System.StringComparison]::OrdinalIgnoreCase)) { continue }
                    $restoreDst = Join-Path $projectRoot $relPath
                    $restoreParent = Split-Path -Parent $restoreDst
                    if (-not (Test-Path -LiteralPath $restoreParent)) {
                        New-Item -ItemType Directory -Path $restoreParent -Force | Out-Null
                    }
                    Copy-Item -LiteralPath $file.FullName -Destination $restoreDst -Force
                }
            }
            if (Test-Path -LiteralPath (Join-Path $projectRoot 'runtime\node.exe') -PathType Leaf) {
                $env:PATH = (Join-Path $projectRoot 'runtime') + ';' + $env:PATH
            }
            Write-UpdateStatus -StatusFile $statusFile -State 'verifying' -FromVersion $fromVersion -TargetVersion $targetVersion -Message 'Verifying restored host.' -ErrorText $failureMessage -BackupDir $backupDir
            Start-UpdateHost -Label 'Restored version' -LaunchId ([guid]::NewGuid().ToString())
            Assert-RunningVersion -Port $port -ExpectedVersion $fromVersion
            Write-UpdateStatus -StatusFile $statusFile -State 'rolled_back' -FromVersion $fromVersion -TargetVersion $targetVersion -ErrorText "Update failed and rolled back to ver$($fromVersion): $failureMessage" -BackupDir $backupDir
        } catch {
            Write-UpdateStatus -StatusFile $statusFile -State 'failed' -FromVersion $fromVersion -TargetVersion $targetVersion -ErrorText "Update failed and rollback errored: $failureMessage / $($_.Exception.Message)" -BackupDir $backupDir
        }
    } elseif ($canRestartOriginal -and !(Test-PortOpen -Port $port)) {
        # No file was changed. Only restart when this job waited for a real host.
        try {
            Write-UpdateStatus -StatusFile $statusFile -State 'verifying' -FromVersion $fromVersion -TargetVersion $targetVersion -Message 'Restarting unchanged host.' -ErrorText $failureMessage
            if (Test-Path -LiteralPath (Join-Path $projectRoot 'runtime\node.exe') -PathType Leaf) {
                $env:PATH = (Join-Path $projectRoot 'runtime') + ';' + $env:PATH
            }
            Start-UpdateHost -Label 'Original version' -LaunchId ([guid]::NewGuid().ToString())
            Assert-RunningVersion -Port $port -ExpectedVersion $fromVersion
            $detail = "Original host ver$fromVersion restarted and verified."
        } catch {
            $detail = "Original host recovery failed: $($_.Exception.Message)"
        }
        Write-UpdateStatus -StatusFile $statusFile -State 'failed' -FromVersion $fromVersion -TargetVersion $targetVersion -ErrorText "Update aborted before install: $failureMessage / $detail"
    } else {
        Write-UpdateStatus -StatusFile $statusFile -State 'failed' -FromVersion $fromVersion -TargetVersion $targetVersion -ErrorText "Update aborted before install: $failureMessage"
    }
    exit 1
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
