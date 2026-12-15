[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$configPath = Join-Path $projectRoot 'config.json'
$dataDir = Join-Path $projectRoot '.data'
$urlPath = Join-Path $dataDir 'tunnel-url.txt'
if (-not (Test-Path -LiteralPath $configPath)) { throw 'Create config.json first.' }
$config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
$port = if ($config.port) { [int]$config.port } else { 8787 }
try { $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2 } catch { $health = $null }
if (-not $health.ok) { & (Join-Path $PSScriptRoot 'start.ps1') }
# tunnel.ps1 refuses to create a second recorded tunnel. Stop it deliberately
# before recreating a URL; do not silently use a stale hostname from disk.
& (Join-Path $PSScriptRoot 'tunnel.ps1') -Quick
if (-not (Test-Path -LiteralPath $urlPath)) { throw 'Tunnel did not produce a URL; inspect .data/tunnel.stderr.log.' }
$publicOrigin = (Get-Content -Raw -LiteralPath $urlPath).Trim()
if ($publicOrigin -notmatch '^https://[a-z0-9-]+\.trycloudflare\.com$') { throw 'Unexpected tunnel URL.' }
$config | Add-Member -NotePropertyName publicOrigin -NotePropertyValue $publicOrigin -Force
[IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false))
& (Join-Path $PSScriptRoot 'stop.ps1') -ServerOnly
& (Join-Path $PSScriptRoot 'start.ps1')
Write-Output "Public test URL: $publicOrigin"
Write-Output 'Keep this computer awake. Password: .data/access.txt. Company browser reachability still requires testing.'
