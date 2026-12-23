param([switch]$NoBrowser, [ValidateRange(1024, 65535)][int]$Port = 4178, [string]$DataDirectory)

$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$entrypoint = Join-Path $projectDir '.local-cluster\app\local-host.js'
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

try {
    try { $locked = $mutex.WaitOne(30000) }
    catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Another AGENTS launcher is still starting the service. Try again shortly.' }

    if (Test-AgentsReady) {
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
        $env:CLUSTER_LOCAL_DATA_DIR = if ($DataDirectory) { [System.IO.Path]::GetFullPath($DataDirectory) } else { Join-Path $projectDir '.local-cluster\data' }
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
