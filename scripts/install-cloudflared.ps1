[CmdletBinding()]
param([uri]$Proxy)
$ErrorActionPreference = 'Stop'
$downloadOptions = @{}
if ($Proxy) { $downloadOptions.Proxy = $Proxy }
$projectRoot = Split-Path -Parent $PSScriptRoot
$toolsDir = Join-Path $projectRoot '.tools'
New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null
$release = Invoke-RestMethod -Uri 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest' @downloadOptions -Headers @{ 'User-Agent' = 'codex-pocket-local' }
$asset = $release.assets | Where-Object name -eq 'cloudflared-windows-amd64.exe' | Select-Object -First 1
if (-not $asset -or $asset.browser_download_url -notlike 'https://github.com/cloudflare/cloudflared/releases/download/*/cloudflared-windows-amd64.exe') { throw 'Official Windows asset not found.' }
if ($asset.digest -notmatch '^sha256:([0-9a-fA-F]{64})$') { throw 'No official SHA256 digest was supplied; inspect the release before installing.' }
$expected = $Matches[1].ToLowerInvariant()
$download = Join-Path $toolsDir 'cloudflared.exe.download'
Invoke-WebRequest -Uri $asset.browser_download_url @downloadOptions -UseBasicParsing -OutFile $download
$actual = (Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw 'Downloaded SHA256 does not match the official release.' }
$destination = Join-Path $toolsDir 'cloudflared.exe'
Move-Item -LiteralPath $download -Destination $destination -Force
@{ version = $release.tag_name; sha256 = $actual; source = $asset.browser_download_url } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $toolsDir 'cloudflared-source.json') -Encoding utf8
& $destination --version
Write-Host "Verified SHA256: $actual"
