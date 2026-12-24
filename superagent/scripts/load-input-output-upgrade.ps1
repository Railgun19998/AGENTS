param([ValidateSet('phase1', 'phase2', 'frame-parser', 'attachment-receipt', 'codex-schema', 'agy-guided', 'native-result-deltas', 'qq-approval-cards', 'qq-button-permission', 'qq-reliability', 'qq-intake', 'optional-verifier', 'planning-readonly', 'agy-recovery', 'planning-files', 'native-file-m1', 'native-file-m23', 'delivery-plan-isolation', 'codex-discovery', 'native-context-envelope', 'agy-sandbox-codex-worker', 'agy-worker-m1-followup', 'runtime-account-cache', 'agy-delivery-reliability', 'agy-acp-startup', 'assistant-author', 'repair-1217', 'meetings-1217', 'agy-mode-recovery', 'managed-collab-1217', 'native-steer-prompt-1218', 'ordinary-delete-1218', 'meeting-autonomy-1218', 'agy-permissions-1219', 'agy-resume-1219', 'meeting-members-1220', 'attachment-preview-1224')][string]$Phase = 'phase1')
$ErrorActionPreference = 'Stop'
$projectDirectory = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $projectDirectory
$entrypoint = (Resolve-Path -LiteralPath '.local-cluster\app\local-host.js').Path
$connection = @(Get-NetTCPConnection -LocalPort 4178 -State Listen -ErrorAction Stop)
if ($connection.Count -ne 1 -or $connection[0].LocalAddress -ne '127.0.0.1') { throw 'Unexpected listener; no process was stopped.' }
$serviceProcess = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $connection[0].OwningProcess)
if (-not $serviceProcess.CommandLine -or $serviceProcess.CommandLine.IndexOf($entrypoint, [StringComparison]::OrdinalIgnoreCase) -lt 0) { throw 'Listener is not this project host.' }
node scripts/load-input-output-upgrade.mjs prepare $Phase
if ($LASTEXITCODE -ne 0) { throw 'Idle check or backup failed; service remains running.' }
node scripts/load-input-output-upgrade.mjs guard $Phase
if ($LASTEXITCODE -ne 0) { throw 'State changed; service remains running.' }
Stop-Process -Id $serviceProcess.ProcessId -Force
$env:CLUSTER_LOCAL_PORT = '4178'
$env:CLUSTER_LOCAL_DATA_DIR = Join-Path $projectDirectory '.local-cluster\data'
$logBase = Join-Path $projectDirectory ('.cache\input-output-upgrade\' + $Phase + '-host-' + [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
try {
    node scripts/load-input-output-upgrade.mjs install $Phase
    if ($LASTEXITCODE -ne 0) { throw 'Candidate install failed.' }
} catch {
    Start-Process -FilePath $serviceProcess.ExecutablePath -ArgumentList ('"' + $entrypoint + '"') -WorkingDirectory $projectDirectory -WindowStyle Hidden -RedirectStandardOutput ($logBase + '.out.log') -RedirectStandardError ($logBase + '.err.log') | Out-Null
    throw
}
$startedService = Start-Process -FilePath $serviceProcess.ExecutablePath -ArgumentList ('"' + $entrypoint + '"') -WorkingDirectory $projectDirectory -WindowStyle Hidden -PassThru -RedirectStandardOutput ($logBase + '.out.log') -RedirectStandardError ($logBase + '.err.log')
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    try { if ((Invoke-WebRequest -UseBasicParsing -Uri 'http://127.0.0.1:4178/' -TimeoutSec 1).StatusCode -eq 200) { break } } catch {}
    Start-Sleep -Milliseconds 300
}
node scripts/load-input-output-upgrade.mjs verify $Phase
if ($LASTEXITCODE -ne 0) { throw 'Loaded host verification failed; inspect the saved backup and logs.' }
Write-Output ('Loaded ' + $Phase + '; PID ' + $startedService.Id)
