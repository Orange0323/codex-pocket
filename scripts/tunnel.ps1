[CmdletBinding()]
param(
    [switch]$Quick,
    [ValidateRange(0, 65535)][int]$Port = 0,
    [ValidateSet('http2', 'quic')][string]$Protocol = 'http2',
    [string]$CloudflaredPath
)

$ErrorActionPreference = 'Stop'
function Get-RecordedStartTicks($Record) {
    if ($Record.startTimeUtcTicks) { return [long]$Record.startTimeUtcTicks }
    $stamp = $Record.startTimeUtc
    if ($stamp -is [DateTime]) { return $stamp.ToUniversalTime().Ticks }
    if ($stamp -is [DateTimeOffset]) { return $stamp.UtcDateTime.Ticks }
    return [DateTimeOffset]::Parse([string]$stamp, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal).UtcDateTime.Ticks
}
$projectRoot = Split-Path -Parent $PSScriptRoot
$dataDir = Join-Path $projectRoot '.data'
if (-not $Quick) {
    Write-Host 'This script does not open a public tunnel unless -Quick is supplied.'
    Write-Host 'Test tunnel: .\scripts\tunnel.ps1 -Quick'
    Write-Host 'Use a named tunnel with a fixed HTTPS hostname for continuing use.'
    Write-Host 'Documentation: https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/'
    return
}

if ($CloudflaredPath) {
    $cloudflaredExe = (Resolve-Path -LiteralPath $CloudflaredPath).Path
} else {
    $command = Get-Command cloudflared.exe -ErrorAction SilentlyContinue
    if ($command) { $cloudflaredExe = $command.Source }
    if (-not $cloudflaredExe) {
        $candidates = @(
            (Join-Path $projectRoot '.tools\cloudflared.exe'),
            (Join-Path $env:ProgramFiles 'cloudflared\cloudflared.exe'),
            (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\cloudflared.exe')
        )
        foreach ($candidate in $candidates) {
            if (Test-Path -LiteralPath $candidate) { $cloudflaredExe = (Resolve-Path -LiteralPath $candidate).Path; break }
        }
    }
}
if (-not $cloudflaredExe) {
    throw 'cloudflared is not installed. Review https://developers.cloudflare.com/tunnel/downloads/ then install from the official source (Windows: winget install --id Cloudflare.cloudflared -e), or pass -CloudflaredPath. This script downloads nothing.'
}
if ([IO.Path]::GetFileName($cloudflaredExe) -ne 'cloudflared.exe') {
    throw '-CloudflaredPath must point to cloudflared.exe.'
}

$effectivePort = 8787
$listenHost = '127.0.0.1'
$configPath = Join-Path $projectRoot 'config.json'
if (Test-Path -LiteralPath $configPath) {
    $config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
    if ($config.port) { $effectivePort = [int]$config.port }
    if ($config.host) { $listenHost = [string]$config.host }
}
if ($env:PORT) { $effectivePort = [int]$env:PORT }
$serverStatePath = Join-Path $dataDir 'server-process.json'
if (Test-Path -LiteralPath $serverStatePath) {
    $serverState = Get-Content -Raw -LiteralPath $serverStatePath | ConvertFrom-Json
    if ($serverState.port) { $effectivePort = [int]$serverState.port }
    if ($serverState.host) { $listenHost = [string]$serverState.host }
}
if ($Port -gt 0) { $effectivePort = $Port }
if ($listenHost -notin @('127.0.0.1', '::1')) { throw 'Only loopback hosts 127.0.0.1 and ::1 are supported.' }
$urlHost = $listenHost
if ($listenHost -eq '::1') { $urlHost = '[::1]' }
$localUrl = "http://${urlHost}:$effectivePort"
try { $health = Invoke-RestMethod -Uri "$localUrl/health" -TimeoutSec 3 } catch { throw "Start the local server first: $localUrl" }
if (-not $health.ok) { throw 'Local health check failed.' }
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
$statePath = Join-Path $dataDir 'tunnel-process.json'
if (Test-Path -LiteralPath $statePath) {
    $saved = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
    $existing = Get-Process -Id ([int]$saved.processId) -ErrorAction SilentlyContinue
    if ($existing -and $existing.StartTime.ToUniversalTime().Ticks -eq (Get-RecordedStartTicks $saved)) {
        throw 'A recorded tunnel is already running. Use scripts\stop.ps1 -TunnelOnly first.'
    }
}

$stdoutPath = Join-Path $dataDir 'tunnel.stdout.log'
$stderrPath = Join-Path $dataDir 'tunnel.stderr.log'
# Proxy environment variables are deliberately left unchanged. Removing them would not bypass TUN.
$tunnelProcess = Start-Process -FilePath $cloudflaredExe -ArgumentList @('tunnel', '--url', $localUrl, '--protocol', $Protocol, '--no-autoupdate') -WorkingDirectory $projectRoot -WindowStyle Hidden -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -PassThru
[ordered]@{
    role = 'tunnel'
    processId = $tunnelProcess.Id
    startTimeUtc = $tunnelProcess.StartTime.ToUniversalTime().ToString('o')
    startTimeUtcTicks = [string]$tunnelProcess.StartTime.ToUniversalTime().Ticks
    executable = $cloudflaredExe
    commandMarker = $localUrl
    projectRoot = $projectRoot
} | ConvertTo-Json | Set-Content -LiteralPath $statePath -Encoding UTF8

$publicUrl = $null
for ($attempt = 0; $attempt -lt 90; $attempt++) {
    $tunnelProcess.Refresh()
    if ($tunnelProcess.HasExited) { break }
    $logText = ''
    foreach ($logPath in @($stderrPath, $stdoutPath)) {
        if (Test-Path -LiteralPath $logPath) { $logText += Get-Content -Raw -LiteralPath $logPath }
    }
    $urlMatch = [regex]::Match($logText, 'https://(?!api\.)[a-z0-9-]+\.trycloudflare\.com\b')
    if ($urlMatch.Success) { $publicUrl = $urlMatch.Value; break }
    Start-Sleep -Milliseconds 500
}
if (-not $publicUrl) {
    throw "No public URL found. Inspect $stderrPath. Tunnel PID: $($tunnelProcess.Id). Stop it with scripts\stop.ps1 -TunnelOnly before retrying."
}
$publicUrl | Set-Content -LiteralPath (Join-Path $dataDir 'tunnel-url.txt') -Encoding UTF8
Write-Host "Quick Tunnel URL: $publicUrl"
Write-Host 'The server requires this exact public origin before a remote login is accepted.'
Write-Host 'Keep the tunnel running, then run:'
Write-Host '  .\scripts\stop.ps1 -ServerOnly'
Write-Host "  .\scripts\start.ps1 -Port $effectivePort -PublicOrigin '$publicUrl'"
Write-Host 'The public URL changes when you recreate the tunnel. Reconfigure PublicOrigin each time.'
Write-Host 'Stop the tunnel: .\scripts\stop.ps1 -TunnelOnly'
Write-Host 'No Clash settings were changed. HTTP/2 tunnel traffic uses TCP 7844; QUIC uses UDP 7844.'
