[CmdletBinding()]
param(
    [ValidateRange(0, 65535)][int]$Port = 0,
    [string]$PublicOrigin,
    [string]$ProxyUrl
)

$ErrorActionPreference = 'Stop'
function Get-RecordedStartTicks($Record) {
    if ($Record.startTimeUtcTicks) { return [long]$Record.startTimeUtcTicks }
    # PowerShell 7 may deserialize an ISO timestamp as DateTime automatically.
    $stamp = $Record.startTimeUtc
    if ($stamp -is [DateTime]) { return $stamp.ToUniversalTime().Ticks }
    if ($stamp -is [DateTimeOffset]) { return $stamp.UtcDateTime.Ticks }
    return [DateTimeOffset]::Parse([string]$stamp, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AssumeUniversal).UtcDateTime.Ticks
}
$projectRoot = Split-Path -Parent $PSScriptRoot
$serverPath = Join-Path $projectRoot 'server.mjs'
$dataDir = Join-Path $projectRoot '.data'
$statePath = Join-Path $dataDir 'server-process.json'
$configPath = Join-Path $projectRoot 'config.json'
if (-not (Test-Path -LiteralPath $serverPath)) { throw "Missing server: $serverPath" }
$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCommand) { throw 'Node.js 22 or later is required: https://nodejs.org/en/download' }
$nodePath = $nodeCommand.Source
$nodeVersion = & $nodePath --version
if ([int]($nodeVersion.TrimStart('v').Split('.')[0]) -lt 22) { throw "Node.js 22 or later is required; found $nodeVersion" }

$config = @{}
if (Test-Path -LiteralPath $configPath) {
    $config = Get-Content -Raw -LiteralPath $configPath -Encoding UTF8 | ConvertFrom-Json
}
$effectivePort = 8787
$listenHost = '127.0.0.1'
if ($config.host) { $listenHost = [string]$config.host }
if ($listenHost -notin @('127.0.0.1', '::1')) { throw 'Only loopback hosts 127.0.0.1 and ::1 are supported.' }
if ($config.port) { $effectivePort = [int]$config.port }
if ($env:PORT) { $effectivePort = [int]$env:PORT }
if ($Port -gt 0) { $effectivePort = $Port }
if ($effectivePort -lt 1 -or $effectivePort -gt 65535) { throw 'Invalid port.' }
New-Item -ItemType Directory -Path $dataDir -Force | Out-Null

if (Test-Path -LiteralPath $statePath) {
    $saved = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
    $existing = Get-Process -Id ([int]$saved.processId) -ErrorAction SilentlyContinue
    if ($existing -and $existing.StartTime.ToUniversalTime().Ticks -eq (Get-RecordedStartTicks $saved)) {
        throw "A recorded server is still running (PID $($saved.processId)). Use scripts\stop.ps1 -ServerOnly first."
    }
    Write-Host 'The previous process record is stale; it will be replaced. No existing process will be stopped.'
}

# Refuse an occupied port before spawning, so another service's /health cannot
# accidentally be mistaken for this server's successful startup.
$portProbe = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Parse($listenHost), $effectivePort)
try {
    $portProbe.Start()
} catch {
    throw "Cannot listen on ${listenHost}:$effectivePort. Stop the service using this port or choose -Port."
} finally {
    $portProbe.Stop()
}

$stdoutPath = Join-Path $dataDir 'server.stdout.log'
$stderrPath = Join-Path $dataDir 'server.stderr.log'
$savedEnvironment = @{}
$overrides = @{}
if ($Port -gt 0) { $overrides['PORT'] = [string]$Port }
if ($PSBoundParameters.ContainsKey('PublicOrigin')) { $overrides['POCKET_PUBLIC_ORIGIN'] = $PublicOrigin }
if ($PSBoundParameters.ContainsKey('ProxyUrl')) { $overrides['POCKET_PROXY_URL'] = $ProxyUrl }
try {
    foreach ($key in $overrides.Keys) {
        $savedEnvironment[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
        [Environment]::SetEnvironmentVariable($key, $overrides[$key], 'Process')
    }
    $serverProcess = Start-Process -FilePath $nodePath -ArgumentList ('"' + $serverPath + '"') -WorkingDirectory $projectRoot -WindowStyle Hidden -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath -PassThru
} finally {
    foreach ($key in $savedEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($key, $savedEnvironment[$key], 'Process')
    }
}

$record = [ordered]@{
    role = 'server'
    processId = $serverProcess.Id
    startTimeUtc = $serverProcess.StartTime.ToUniversalTime().ToString('o')
    startTimeUtcTicks = [string]$serverProcess.StartTime.ToUniversalTime().Ticks
    executable = $nodePath
    commandMarker = $serverPath
    projectRoot = $projectRoot
    port = $effectivePort
    host = $listenHost
}
$record | ConvertTo-Json | Set-Content -LiteralPath $statePath -Encoding UTF8
$urlHost = $listenHost
if ($listenHost -eq '::1') { $urlHost = '[::1]' }
$localUrl = "http://${urlHost}:$effectivePort"
$healthy = $false
for ($attempt = 0; $attempt -lt 20; $attempt++) {
    $serverProcess.Refresh()
    if ($serverProcess.HasExited) { break }
    try {
        $health = Invoke-RestMethod -Uri "$localUrl/health" -TimeoutSec 1
        if ($health.ok) { $healthy = $true; break }
    } catch { }
    Start-Sleep -Milliseconds 300
}
if (-not $healthy) {
    throw "Server did not become healthy. Inspect $stderrPath and $stdoutPath. Its recorded PID is $($serverProcess.Id)."
}
Write-Host "Codex Pocket is running: $localUrl (PID $($serverProcess.Id))"
Write-Host "Initial password file: $(Join-Path $dataDir 'access.txt')"
Write-Host 'If POCKET_PASSWORD is set, use that password instead.'
Write-Host "Logs: $stdoutPath and $stderrPath"
Write-Host 'Stop: .\scripts\stop.ps1 -ServerOnly'
