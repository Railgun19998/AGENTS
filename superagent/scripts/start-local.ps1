param([switch]$NoBrowser, [ValidateRange(1024, 65535)][int]$Port = 4178, [string]$DataDirectory)

$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$entrypoint = Join-Path $projectDir '.local-cluster\app\local-host.js'
$dataDir = if ($DataDirectory) { [System.IO.Path]::GetFullPath($DataDirectory) } else { Join-Path $projectDir '.local-cluster\data' }
$url = "http://127.0.0.1:$Port"
$mutex = New-Object System.Threading.Mutex($false, "Local\AGENTS.LocalHost.$Port")
$locked = $false

function Test-AgentsReady {
    try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri "$url/" -TimeoutSec 2
        return ($response.StatusCode -eq 200 -and
            ($response.Content.Contains('<title>AGENTS</title>') -or $response.Content.Contains('<title>Agent Cluster')) -and
            $response.Content.Contains('src="/local-ui.js"'))
    } catch {
        return $false
    }
}

function Assert-AgentsInstance([int]$StartedPid = 0) {
    $listeners = @(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter "LocalPort = $Port AND State = 2")
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or
        ($StartedPid -and $listeners[0].OwningProcess -ne $StartedPid)) {
        throw "Unexpected listener on port $Port. No browser was opened."
    }
    try {
        $instance = Invoke-RestMethod -UseBasicParsing -Uri "$url/orchestrator/api/local-instance" -Headers @{ 'x-orchestrator-request' = '1' } -TimeoutSec 5 -MaximumRedirection 0
    } catch {
        # During rollback only a process we just launched with the requested environment is known.
        if ($StartedPid -and $_.Exception.Response.StatusCode -eq 404) { return }
        throw "Cannot confirm the AGENTS instance on port $Port. For an older host, use its original launcher."
    }
    if ($instance.pid -ne $listeners[0].OwningProcess -or $instance.port -ne $Port -or
        ($env:CLUSTER_LOCAL_UPDATE_RUN -and $instance.update_run -ne $env:CLUSTER_LOCAL_UPDATE_RUN) -or
        $instance.entrypoint -ne $entrypoint -or !$instance.data_dir -or $instance.data_dir.TrimEnd('\') -ne $dataDir.TrimEnd('\')) {
        throw "Port $Port does not match the requested AGENTS installation and data directory."
    }
}

try {
    try { $locked = $mutex.WaitOne(30000) }
    catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Another AGENTS launcher is still starting the service. Try again shortly.' }

    if (Test-AgentsReady) {
        Assert-AgentsInstance
        Write-Host "AGENTS is already running: $url"
    } else {
        $connection = New-Object System.Net.Sockets.TcpClient
        try {
            try { $connection.Connect('127.0.0.1', $Port) } catch {}
            if ($connection.Connected) { throw "Port $Port is occupied but AGENTS is not ready. No second instance was started." }
        } finally { $connection.Dispose() }

        if (-not (Test-Path -LiteralPath $entrypoint -PathType Leaf)) {
            throw "Build missing. Run 'npm run local:build' in $projectDir first."
        }
        $node = (Get-Command node.exe -ErrorAction Stop).Source
        $logDir = Join-Path $projectDir '.local-cluster\logs'
        New-Item -ItemType Directory -Path $logDir -Force | Out-Null
        $env:CLUSTER_LOCAL_PORT = [string]$Port
        $env:CLUSTER_LOCAL_DATA_DIR = $dataDir
        $service = Start-Process -FilePath $node -ArgumentList ('"' + $entrypoint + '"') `
            -WorkingDirectory $projectDir -WindowStyle Hidden -PassThru `
            -RedirectStandardOutput (Join-Path $logDir 'host.out.log') `
            -RedirectStandardError (Join-Path $logDir 'host.err.log')

        $timer = [System.Diagnostics.Stopwatch]::StartNew()
        while (-not (Test-AgentsReady)) {
            if ($service.HasExited) { throw "AGENTS exited. See $logDir\host.err.log" }
            if ($timer.Elapsed.TotalSeconds -ge 20) { throw "AGENTS is not ready yet. See logs in $logDir" }
            Start-Sleep -Milliseconds 500
        }
        Assert-AgentsInstance $service.Id
        Write-Host "AGENTS started in the background: $url (PID $($service.Id))"
    }

    if (-not $NoBrowser) { Start-Process $url }
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
