[CmdletBinding()]
param(
    [switch]$ServerOnly,
    [switch]$TunnelOnly
)

$ErrorActionPreference = 'Stop'
function Get-RecordedStartTicks($Record) {
    if ($Record.startTimeUtcTicks) { return [long]$Record.startTimeUtcTicks }
    $stamp = $Record.startTimeUtc
    if ($stamp -is [DateTime]) { return $stamp.ToUniversalTime().Ticks }
    if ($stamp -is [DateTimeOffset]) { return $stamp.UtcDateTime.Ticks }
    return [DateTimeOffset]::Parse([string]$stamp, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal).UtcDateTime.Ticks
}
if ($ServerOnly -and $TunnelOnly) { throw 'Choose only one of -ServerOnly and -TunnelOnly, or neither to stop both.' }
$projectRoot = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $projectRoot '.data'
$roles = @('tunnel', 'server')
if ($ServerOnly) { $roles = @('server') }
if ($TunnelOnly) { $roles = @('tunnel') }

$allProcesses = @(Get-CimInstance Win32_Process)
$parentByPid = @{}
foreach ($candidate in $allProcesses) {
    $parentByPid[[int]$candidate.ProcessId] = [int]$candidate.ParentProcessId
}
$ancestorIds = New-Object System.Collections.ArrayList
$currentId = $PID
for ($depth = 0; $depth -lt 32; $depth++) {
    if (-not $parentByPid.ContainsKey($currentId)) { break }
    $parentId = [int]$parentByPid[$currentId]
    if ($parentId -le 0 -or $ancestorIds.Contains($parentId)) { break }
    [void]$ancestorIds.Add($parentId)
    $currentId = $parentId
}

foreach ($role in $roles) {
    $statePath = Join-Path $dataDir "$role-process.json"
    if (-not (Test-Path -LiteralPath $statePath)) { Write-Host "No recorded $role process."; continue }
    $saved = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
    if ($saved.role -ne $role -or $saved.projectRoot -ne $projectRoot) {
        throw "Unexpected process record; refusing to stop anything: $statePath"
    }
    $targetId = [int]$saved.processId
    if ($targetId -le 0 -or $targetId -eq $PID) { throw "Invalid process ID in $statePath" }
    $targetProcess = Get-Process -Id $targetId -ErrorAction SilentlyContinue
    if (-not $targetProcess) {
        Remove-Item -LiteralPath $statePath
        Write-Host "The recorded $role process has already exited."
        continue
    }
    if ($targetProcess.StartTime.ToUniversalTime().Ticks -ne (Get-RecordedStartTicks $saved)) {
        throw "PID $targetId has been reused. No process was stopped. Review and remove the stale record: $statePath"
    }
    $processInfo = Get-CimInstance Win32_Process -Filter "ProcessId = $targetId"
    if (-not $processInfo -or $processInfo.ExecutablePath -ne $saved.executable -or -not $saved.commandMarker -or $processInfo.CommandLine.IndexOf([string]$saved.commandMarker, [StringComparison]::OrdinalIgnoreCase) -lt 0) {
        throw "The $role process identity could not be verified. No process was stopped. PID: $targetId"
    }
    if ($role -eq 'server' -and $saved.commandMarker -ne (Join-Path $projectRoot 'server.mjs')) {
        throw 'The server record does not refer to this project.'
    }
    if ($role -eq 'tunnel' -and ($processInfo.Name -ne 'cloudflared.exe' -or $saved.commandMarker -notmatch '^http://(?:127\.0\.0\.1|\[::1\]):\d+$')) {
        throw 'The tunnel record is not a loopback cloudflared process.'
    }
    if ($ancestorIds.Contains($targetId)) {
        throw 'Refusing to stop this process tree from inside it. Use restart-codex.ps1 with -ScheduleInSeconds 45 so Task Scheduler runs outside Pocket.'
    }
    # Identity is checked before stopping this application's tree, including its app-server child.
    & "$env:SystemRoot\System32\taskkill.exe" /PID $targetId /T /F
    if ($LASTEXITCODE -ne 0) { throw "Could not stop $role PID $targetId; process record retained." }
    Remove-Item -LiteralPath $statePath
    Write-Host "Stopped $role and its child processes."
}
