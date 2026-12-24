[CmdletBinding()]
param([switch]$CheckOnly, [ValidateRange(1024, 65535)][int]$Port = 4178, [string]$DataDirectory)

$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$entrypoint = Join-Path $projectDir '.local-cluster\app\local-host.js'
$dataDir = if ($DataDirectory) { [System.IO.Path]::GetFullPath($DataDirectory) } else { Join-Path $projectDir '.local-cluster\data' }
$mutex = New-Object System.Threading.Mutex($false, "Local\AGENTS.LocalHost.$Port")
$locked = $false
$service = $null

function Get-AgentsListener {
    # An empty CIM result is distinct from a permission error.
    $listeners = @(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter "LocalPort = $Port AND State = 2")
    if ($listeners.Count -eq 0) { return }
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1') {
        throw "Unexpected listener on port $Port. No other process will be stopped."
    }
    return $listeners[0].OwningProcess
}

try {
    try { $locked = $mutex.WaitOne(30000) }
    catch [System.Threading.AbandonedMutexException] { $locked = $true }
    if (-not $locked) { throw 'Another AGENTS launcher is busy. Try again shortly.' }
    $ownerId = Get-AgentsListener
    if ($null -eq $ownerId) {
        Write-Host 'AGENTS is already stopped.'
        return
    }

    # Hold the handle across checks so a recycled PID cannot redirect the stop.
    $service = Get-Process -Id $ownerId
    $null = $service.Handle
    $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$ownerId"
    $nodePath = [regex]::Escape($service.Path)
    $scriptPath = [regex]::Escape($entrypoint)
    if ($service.ProcessName -ne 'node' -or !$processInfo.CommandLine -or
        $processInfo.CommandLine.Replace('/', '\') -notmatch ('^\s*(?:"{0}"|{0})\s+(?:"{1}"|{1})\s*$' -f $nodePath, $scriptPath)) {
        throw "Port $Port does not match this AGENTS launcher. For a foreground server use Ctrl+C in its terminal."
    }

    $url = "http://127.0.0.1:$Port/orchestrator/api/local-instance"
    $headers = @{ 'x-orchestrator-request' = '1' }
    try {
        $instance = Invoke-RestMethod -UseBasicParsing -Uri $url -Headers $headers -TimeoutSec 5 -MaximumRedirection 0
    } catch {
        throw "Cannot confirm the AGENTS instance on port $Port. Service left running. For an older host, use its original launcher."
    }
    if ($instance.pid -ne $ownerId -or $instance.port -ne $Port -or !$instance.nonce -or
        $instance.entrypoint -ne $entrypoint -or !$instance.data_dir -or $instance.data_dir.TrimEnd('\') -ne $dataDir.TrimEnd('\')) {
        throw "Port $Port does not match the requested AGENTS installation and data directory. Service left running."
    }
    if ((Get-AgentsListener) -ne $ownerId -or $service.HasExited) { throw 'AGENTS changed during checks. Try again.' }
    $headers['x-agents-instance'] = $instance.nonce
    $headers['x-agents-action'] = if ($CheckOnly) { 'idle' } else { 'stop' }
    try {
        $result = Invoke-RestMethod -UseBasicParsing -Method Post -Uri $url -Headers $headers -TimeoutSec 15 -MaximumRedirection 0
        if ($result.idle -ne $true -or $result.pid -ne $ownerId) { throw 'Unexpected idle response.' }
    } catch {
        throw 'AGENTS is busy or could not be confirmed idle. No forced termination was attempted. Check the service and retry.'
    }
    if ($CheckOnly) {
        Write-Host "AGENTS is idle (PID $ownerId). Check only, service left running."
        return
    }
    if (!$service.WaitForExit(10000)) { throw 'Timed out waiting for AGENTS to exit.' }
    if ($null -ne (Get-AgentsListener)) { throw "AGENTS exited but port $Port is in use again." }
    Write-Host "AGENTS stopped (PID $ownerId)."
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
} finally {
    if ($service) { $service.Dispose() }
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
