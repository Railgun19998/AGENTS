[CmdletBinding()]
param([switch]$CheckOnly)

$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$entrypoint = Join-Path $projectDir '.local-cluster\app\local-host.js'
$mutex = New-Object System.Threading.Mutex($false, 'Local\AGENTS.LocalHost.4178')
$locked = $false
$service = $null

function Get-AgentsListener {
    # An empty CIM result is distinct from a permission error.
    $listeners = @(Get-CimInstance -Namespace root/StandardCimv2 -ClassName MSFT_NetTCPConnection -Filter 'LocalPort = 4178 AND State = 2')
    if ($listeners.Count -eq 0) { return }
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1') {
        throw 'Unexpected listener on port 4178. No other process will be stopped.'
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
        throw 'Port 4178 does not match this AGENTS launcher. For a foreground server use Ctrl+C in its terminal.'
    }

    if ((Get-AgentsListener) -ne $ownerId -or $service.HasExited) { throw 'AGENTS changed during checks. Try again.' }
    Push-Location -LiteralPath $projectDir
    try {
        $node = (Get-Command node.exe).Source
        try {
            $result = & $node --no-warnings scripts/load-input-output-upgrade.mjs idle 2>$null
            if ($LASTEXITCODE -ne 0 -or ($result -join '') -cne '{"idle":true}') { throw 'Idle check failed.' }
        } catch {
            throw 'AGENTS is busy or could not be confirmed idle. Service left running. Wait for tasks and chats to finish and retry.'
        }
    } finally { Pop-Location }

    if ($service.HasExited) { throw 'AGENTS exited during checks.' }
    if ($CheckOnly) {
        Write-Host "AGENTS is idle (PID $ownerId). Check only, service left running."
        return
    }
    $service.Kill()
    if (!$service.WaitForExit(10000)) { throw 'Timed out waiting for AGENTS to exit.' }
    if ($null -ne (Get-AgentsListener)) { throw 'AGENTS exited but port 4178 is in use again.' }
    Write-Host "AGENTS stopped (PID $ownerId)."
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
} finally {
    if ($service) { $service.Dispose() }
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
