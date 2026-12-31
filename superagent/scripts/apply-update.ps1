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
    param([string]$Path, [object]$Data, [string]$ExpectedRun)
    $isStatus = $PSBoundParameters.ContainsKey('ExpectedRun')
    if ($isStatus) {
        if ($Path -ne (Join-Path $updatesDir 'status.json')) { throw 'Unexpected update status path.' }
        Assert-InstallPath $Path
    }
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $json = $Data | ConvertTo-Json -Depth 8
    $temp = $Path + '.' + [guid]::NewGuid().ToString() + '.tmp'
    [System.IO.File]::WriteAllText($temp, $json, $utf8NoBom)
    $timer = [Diagnostics.Stopwatch]::StartNew()
    for ($attempt = 0; ; $attempt++) {
        try {
            if ($isStatus) {
                # An updater with a delayed write must not overwrite another handoff.
                Assert-InstallPath $Path
                Assert-InstallPath $temp
                if ($ExpectedRun -or [IO.File]::Exists($Path)) {
                    $prior = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json
                    if ([string]$prior.run_id -cne $ExpectedRun -or
                        $prior.state -notin @('applying','stopping','installing','verifying')) {
                        throw 'Update status run ID or state changed.'
                    }
                }
            }
            if ([System.IO.File]::Exists($Path)) {
                # Windows PowerShell converts ordinary $null into an empty path here.
                [System.IO.File]::Replace($temp, $Path, [System.Management.Automation.Language.NullString]::Value)
            } else {
                [System.IO.File]::Move($temp, $Path)
            }
            return
        } catch {
            # A Windows reader can temporarily deny rename/delete sharing. Never
            # delete status.json, change its ACL or retry the installation itself.
            $cause = $_.Exception.GetBaseException()
            if (($cause -isnot [IO.IOException] -and $cause -isnot [UnauthorizedAccessException]) -or
                ($cause.HResult -band 0xffff) -notin @(5,32,33) -or $attempt -ge 50 -or
                $timer.ElapsedMilliseconds -ge 4000 -or ![IO.File]::Exists($temp)) { throw }
            Start-Sleep -Milliseconds 80
        }
    }
}

function Normalize-Version {
    param([string]$Value)
    if (-not $Value) { return '' }
    return ($Value.Trim() -replace '^(?i)ver', '' -replace '^(?i)v', '')
}

function Assert-ResourceCompatibility {
    param([string]$DatabasePath, [string]$PreviousPath = '')
    # The original host checks before handing off. Recheck under the install lock:
    # a failed candidate may have written a lease after the backup was taken.
    $node = Join-Path $projectRoot 'runtime\node.exe'
    if (![IO.File]::Exists($node)) { $node = (Get-Command node.exe -ErrorAction Stop).Source }
    @'
const { DatabaseSync } = require('node:sqlite')
function version(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    if (db.prepare("SELECT 1 FROM kv WHERE key GLOB 'resource-lease:*' AND json_extract(value,'$.state') IS NOT 'released' LIMIT 1").get())
      throw Error('Resource leases remain active or require review')
    const schema = Number(db.prepare("SELECT value FROM kv WHERE key='schema'").get()?.value)
    if (!Number.isSafeInteger(schema) || schema > 16 || schema < 10) throw Error('Unsupported store version')
    return schema
  } finally { db.close() }
}
const current = version(process.argv[2])
if (process.argv[3] && current !== version(process.argv[3])) throw Error('Database version changed')
'@ | & $node --no-warnings - $DatabasePath $PreviousPath
    if ($LASTEXITCODE -ne 0) { throw 'Resource leases or database compatibility could not be verified. No version switch or database replacement is safe.' }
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

function Assert-InstallPath([string]$Path) {
    # The package must never write through a junction, including one inside scripts/ or prompts/.
    $cursor = [IO.Path]::GetFullPath($Path)
    if (!$cursor.StartsWith($projectRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
        throw "Path outside the AGENTS installation: $cursor"
    }
    while ($cursor -ne $projectRoot) {
        if ([IO.File]::Exists($cursor) -or [IO.Directory]::Exists($cursor)) {
            if ([IO.File]::GetAttributes($cursor) -band [IO.FileAttributes]::ReparsePoint) {
                throw "Refused redirected update path: $cursor"
            }
        }
        $cursor = [IO.Path]::GetDirectoryName($cursor)
    }
}

function Clear-UpdateStaging {
    # Only this run's generated subdirectory. Leave the backup and failed recovery evidence alone.
    if ($runId -match '^[a-f0-9-]{36}$' -and $targetVersion -match '^\d+\.\d+\.\d+$' -and
        $stagingDir -eq (Join-Path $updatesDir "staging\$targetVersion-$runId")) {
        try {
            Assert-InstallPath $stagingDir
            [IO.Directory]::Delete($stagingDir, $true)
        } catch { [Console]::Error.WriteLine("Could not clear staging: $($_.Exception.Message)") }
    }
}

function Assert-FullPackage {
    $sa = Join-Path $extractDir 'superagent'
    $app = Join-Path $sa '.local-cluster\app'
    foreach ($file in @('package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'scripts\start-local.ps1',
            'scripts\stop-local.ps1', 'scripts\apply-update.ps1', '.local-cluster\app\build-manifest.json')) {
        if (![IO.File]::Exists((Join-Path $sa $file))) { throw "Missing Windows package entry: $file" }
    }
    $pkg = [IO.File]::ReadAllText((Join-Path $sa 'package.json')) | ConvertFrom-Json
    $build = [IO.File]::ReadAllText((Join-Path $app 'build-manifest.json')) | ConvertFrom-Json
    if ($pkg.name -cne 'dsh-superagent' -or $pkg.version -ne $targetVersion -or
        $build.schema -ne 1 -or $build.version -ne $targetVersion) { throw 'Windows build version mismatch.' }
    $lock = (Get-FileHash -LiteralPath (Join-Path $sa 'pnpm-lock.yaml') -Algorithm SHA256).Hash
    if ($lock -ne $job.lockfile_sha256) { throw 'Windows dependency lockfile mismatch.' }
    $nodeExe = Join-Path $extractDir 'runtime\node.exe'
    if (![IO.File]::Exists($nodeExe) -or ![IO.Directory]::Exists((Join-Path $sa 'node_modules')) -or
        [Diagnostics.FileVersionInfo]::GetVersionInfo($nodeExe).FileMajorPart -ne [int]$job.runtime_major) {
        throw 'Windows runtime or dependencies missing or incompatible.'
    }
    $entries = @($build.files.PSObject.Properties)
    if ([IO.Directory]::GetFiles($app).Length -ne $entries.Count + 1) { throw 'Windows build file set mismatch.' }
    foreach ($name in @('local-host.js','local-ui.js','document-worker.js','dsh-worker.js','pdf-worker.js')) {
        if (!$build.files.$name) { throw "Missing application entry: $name" }
    }
    foreach ($file in $entries) {
        if ($file.Name -notmatch '^[\w-][\w.-]*$' -or $file.Name -eq 'build-manifest.json' -or
            (Get-FileHash -LiteralPath (Join-Path $app $file.Name) -Algorithm SHA256).Hash -ne $file.Value) {
            throw "Invalid application entry: $($file.Name)"
        }
        if ($file.Name -in @('local-host.js', 'local-ui.js')) {
            $reader = [IO.File]::OpenText((Join-Path $app $file.Name))
            try {
                if ($reader.ReadLine().Trim() -cne "/* AGENTS build $targetVersion */") { throw 'Application build banner mismatch.' }
            } finally { $reader.Dispose() }
        }
    }
}

function Expand-UpdateArchive {
    $archive = [IO.Compression.ZipFile]::OpenRead($patchZip)
    try {
        $prefix = "AGENTS-ver$targetVersion-windows-x64/"
        $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
        $buffer = [byte[]]::new(131072)
        $length = 0L
        if ($archive.Entries.Count -gt 100000) { throw 'Too many update entries.' }
        foreach ($entry in $archive.Entries) {
            $rel = $entry.FullName
            if ($rel -match '[\\:*?"<>|\x00-\x1f]|(^|/)[^/]*[. ](/|$)|(^|/)(con|prn|aux|nul|com\d|lpt\d)(\.|/|$)|^/|//' -or
                ($entry.ExternalAttributes -band 0x400) -or (($entry.ExternalAttributes -shr 16) -band 0xf000) -eq 0xa000) {
                throw "Invalid update entry: $rel"
            }
            if ($full) {
                if (!$rel.StartsWith($prefix, [StringComparison]::Ordinal)) { throw 'Unexpected Windows package root.' }
                $rel = $rel.Substring($prefix.Length)
            }
            if (!$rel -or $rel.EndsWith('/')) { continue }
            if (!$seen.Add($rel)) { throw "Duplicate update entry: $rel" }
            $bulk = $full -and $rel -cmatch '^(runtime/|superagent/node_modules/).+'
            if ($bulk) {
                if ($rel -match '(^|/)(\.env(\.|/|$)|\.local-cluster(/|$)|\.git(/|$))') { throw "Invalid dependency entry: $rel" }
            } elseif (!($full -and $rel -cmatch '^superagent/pnpm-(lock|workspace)\.yaml$') -and !(Test-AllowedPatchEntry $rel)) {
                throw "Refused disallowed patch entry: $rel"
            }
            $length += $entry.Length
            if ($length -gt 3GB -or $entry.Length -gt 1GB) { throw 'Update archive is too large to unpack.' }
            $path = $rel.Replace('/', '\')
            $dest = [IO.Path]::GetFullPath([IO.Path]::Combine($extractDir, $path))
            if (!$dest.StartsWith($extractDir + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "Invalid path: $rel" }
            # Use .NET paths, including for the long dependency paths inside the staging directory.
            $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
            $inputStream = $entry.Open()
            try {
                $outputStream = [IO.File]::Open($dest, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
                try {
                    while (($read = $inputStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
                        if ($outputStream.Position + $read -gt $entry.Length) { throw "Invalid expanded size: $rel" }
                        $outputStream.Write($buffer, 0, $read)
                    }
                    if ($outputStream.Position -ne $entry.Length) { throw "Truncated update entry: $rel" }
                } finally { $outputStream.Dispose() }
            } finally { $inputStream.Dispose() }
            if (!$bulk) {
                if ($rel -match '~[0-9]') { throw "Invalid short path in update: $rel" }
                Assert-InstallPath ([IO.Path]::Combine($projectRoot, $path))
                $extractedEntries.Add($rel)
            }
        }
    } finally { $archive.Dispose() }
    if ($extractedEntries.Count -eq 0) { throw 'Update archive contains no installable files.' }
    if ($full) { Assert-FullPackage }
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
                    (!$runId -or $body.last_update.run_id -eq $runId) -and
                    (!$full -or $ExpectedVersion -ne $targetVersion -or
                        ($body.runtime_major -eq $job.runtime_major -and $body.lockfile_sha256 -eq $job.lockfile_sha256))) { return }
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
    if ($full) { $payload.mode = 'full' }
    Write-JsonFile -Path $StatusFile -Data $payload -ExpectedRun $runId
}

if (-not (Test-Path -LiteralPath $JobFile -PathType Leaf)) {
    throw "Update job file not found: $JobFile"
}

$job = [System.IO.File]::ReadAllText($JobFile, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
$full = $job.mode -eq 'full'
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
$movedDirectories = New-Object System.Collections.Generic.List[string]
$dbNames = @('orchestrator.sqlite', 'orchestrator.sqlite-wal', 'orchestrator.sqlite-shm')
$lease = $null
$backedUpApp = $false

try {
    try { $locked = $mutex.WaitOne(15000) }
    catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) {
        throw 'Another AGENTS update is already running.'
    }

    if ($job.schema -ge 2 -and !$runId) { throw 'Missing update run ID.' }
    if ($job.mode -and $job.mode -notin @('patch','full')) { throw 'Unsupported update mode.' }
    if ($full) {
        if (!$runId -or $job.schema -ne 2 -or $targetVersion -notmatch '^\d+\.\d+\.\d+$' -or
            $job.lockfile_sha256 -notmatch '^[a-f0-9]{64}$' -or [int]$job.runtime_major -lt 1 -or
            $superagentDir -ne (Join-Path $projectRoot 'superagent') -or
            ![IO.File]::Exists((Join-Path $projectRoot 'runtime\node.exe')) -or
            ![IO.Directory]::Exists((Join-Path $superagentDir 'node_modules')) -or
            [IO.Directory]::Exists((Join-Path $superagentDir 'src'))) { throw 'Expected a packaged Windows installation.' }
        foreach ($rel in @('runtime', 'superagent\node_modules', 'superagent\.local-cluster\app', 'superagent\.local-cluster\updates')) {
            $managed = Join-Path $projectRoot $rel
            Assert-InstallPath $managed
            if (($dataDir.TrimEnd('\') + '\').StartsWith($managed + '\', [StringComparison]::OrdinalIgnoreCase)) {
                throw 'Data directory overlaps a directory replaced by the update.'
            }
        }
    }
    Assert-InstallPath $stagingDir
    Assert-InstallPath $backupDir
    if ($updatesDir -ne (Join-Path $superagentDir '.local-cluster\updates') -or
        !($stagingDir + '\').StartsWith($updatesDir + '\staging\', [StringComparison]::OrdinalIgnoreCase) -or
        !$backupDir.StartsWith($updatesDir + '\backups\', [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Invalid update staging or backup directory.'
    }
    if (-not (Test-Path -LiteralPath $patchZip -PathType Leaf)) {
        throw "Update archive missing: $patchZip"
    }
    $actualHash = (Get-FileHash -LiteralPath $patchZip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $expectedHash) {
        throw "Update SHA-256 mismatch (expected $expectedHash, got $actualHash)."
    }

    $extractDir = Join-Path $stagingDir 'extracted'
    if (Test-Path -LiteralPath $extractDir) { throw 'Update extraction directory is not empty.' }
    $null = [IO.Directory]::CreateDirectory($extractDir)

    $extractedEntries = New-Object System.Collections.Generic.List[string]
    Expand-UpdateArchive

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

    Write-UpdateStatus -StatusFile $statusFile -State 'installing' -FromVersion $fromVersion -TargetVersion $targetVersion -Message 'Backing up data and installing update files.'

    # Both patch and full installs must exclude other hosts on all ports until launch.
    $lease = [IO.File]::Open((Join-Path $dataDir 'local-host.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    if ($full) {
        if (Test-Path -LiteralPath $backupDir) { throw 'Windows update backup already exists.' }
        if (![IO.File]::Exists((Join-Path $dataDir 'orchestrator.sqlite'))) { throw 'Cannot back up missing application database.' }
    }
    $liveDatabase = Join-Path $dataDir 'orchestrator.sqlite'
    Assert-ResourceCompatibility -DatabasePath $liveDatabase
    $backupDataDir = Join-Path $backupDir 'data'
    $backupFilesDir = Join-Path $backupDir 'files'
    New-Item -ItemType Directory -Path $backupDataDir -Force | Out-Null
    New-Item -ItemType Directory -Path $backupFilesDir -Force | Out-Null

    foreach ($dbName in $dbNames) {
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

    if (!$full -and $hasAppFiles -and (Test-Path -LiteralPath $appDir -PathType Container)) {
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

    if ($full) {
        # Rename each tree on the same volume. Never merge old and new dependency files.
        $bundleBackup = Join-Path $backupDir 'bundle'
        foreach ($rel in @('runtime', 'superagent\node_modules', 'superagent\.local-cluster\app')) {
            $target = Join-Path $projectRoot $rel
            $old = Join-Path $bundleBackup $rel
            $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($old))
            [IO.Directory]::Move($target, $old)
            $movedDirectories.Add($rel)
            [IO.Directory]::Move((Join-Path $extractDir $rel), $target)
        }
    } elseif ($hasAppFiles) {
        if (Test-Path -LiteralPath $appDir -PathType Container) {
            Get-ChildItem -LiteralPath $appDir -File -ErrorAction SilentlyContinue | Remove-Item -Force
        } else {
            New-Item -ItemType Directory -Path $appDir -Force | Out-Null
        }
    }

    foreach ($rel in $extractedEntries) {
        if ($full -and $rel.StartsWith('superagent/.local-cluster/app/')) { continue }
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
    if ($lease) { $lease.Dispose(); $lease = $null }
    Start-UpdateHost -Label 'New version' -LaunchId $launchId
    Assert-RunningVersion -Port $port -ExpectedVersion $targetVersion

    Write-UpdateStatus -StatusFile $statusFile -State 'succeeded' -FromVersion $fromVersion -TargetVersion $targetVersion -Message "Updated to ver$targetVersion" -BackupDir $backupDir

    Clear-UpdateStaging
    try {
        $backupsRoot = Join-Path $updatesDir 'backups'
        if (Test-Path -LiteralPath $backupsRoot -PathType Container) {
            $oldBackups = Get-ChildItem -LiteralPath $backupsRoot -Directory | Where-Object { $_.Name -match '^\d+\.\d+\.\d+-\d{13}$' } | Sort-Object LastWriteTime -Descending | Select-Object -Skip 3
            foreach ($old in $oldBackups) {
                Assert-InstallPath $old.FullName
                [IO.Directory]::Delete($old.FullName, $true)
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
            if (!$lease) {
                $lease = [IO.File]::Open((Join-Path $dataDir 'local-host.lock'), 'Open', 'ReadWrite', 'None')
            }
            # A byte-for-byte SQLite restore would discard post-backup approvals, receipts
            # and operation evidence. Roll back only the application, using the live data.
            Assert-ResourceCompatibility -DatabasePath $liveDatabase -PreviousPath (Join-Path $backupDataDir 'orchestrator.sqlite')
            if ($full) {
                foreach ($rel in $movedDirectories) {
                    $target = Join-Path $projectRoot $rel
                    if ([IO.Directory]::Exists($target)) {
                        [IO.Directory]::Move($target, (Join-Path $extractDir $rel))
                    }
                    [IO.Directory]::Move((Join-Path $bundleBackup $rel), $target)
                }
            }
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
            if ($lease) { $lease.Dispose(); $lease = $null }
            Start-UpdateHost -Label 'Restored version' -LaunchId ([guid]::NewGuid().ToString())
            Assert-RunningVersion -Port $port -ExpectedVersion $fromVersion
            Write-UpdateStatus -StatusFile $statusFile -State 'rolled_back' -FromVersion $fromVersion -TargetVersion $targetVersion -ErrorText "Update failed and rolled back to ver$($fromVersion): $failureMessage" -BackupDir $backupDir
            if ($full) { Clear-UpdateStaging }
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
            if ($lease) { $lease.Dispose(); $lease = $null }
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
    if ($lease) { $lease.Dispose() }
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
