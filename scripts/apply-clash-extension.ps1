[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidatePattern('^[A-Za-z0-9_-]+$')]
    [string]$ProfileId
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$clashRoot = Join-Path $env:APPDATA 'io.github.clash-verge-rev.clash-verge-rev'
$scriptName = $ProfileId + '.js'
$scriptPath = Join-Path (Join-Path $clashRoot 'profiles') $scriptName
$backupDir = Join-Path $projectRoot ('.data\clash-backup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
$currentScript = Get-Content -Encoding UTF8 -Raw -LiteralPath $scriptPath
if ($currentScript -notmatch 'CODEX Pocket' -and $currentScript -notmatch '(?s)^\s*// Define main function \(script entry\)\s*function main\(config, profileName\)\s*\{\s*return config;\s*\}\s*$') {
    throw 'Subscription script was changed; inspect and merge it before proceeding.'
}
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
foreach ($file in @('config.yaml', 'profiles.yaml', 'clash-verge.yaml')) {
    Copy-Item -LiteralPath (Join-Path $clashRoot $file) -Destination (Join-Path $backupDir $file)
}
Copy-Item -LiteralPath $scriptPath -Destination (Join-Path $backupDir $scriptName)
$source = Get-Content -Encoding UTF8 -Raw -LiteralPath (Join-Path $PSScriptRoot 'clash-pocket-extension.js')
[IO.File]::WriteAllText($scriptPath, $source, [Text.UTF8Encoding]::new($false))
Write-Output "Backup: $backupDir"
Write-Output 'Extension saved. Re-activate the current subscription in Clash Verge to regenerate its runtime configuration.'
