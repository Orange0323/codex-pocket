param(
    [string]$Output = (Join-Path (Split-Path -Parent $PSScriptRoot) 'bin\codex-pocket-launcher.exe')
)
$ErrorActionPreference = 'Stop'
$msvcRoot = 'D:\Program Files\Microsoft Visual Studio\2022\Community\VC\Tools\MSVC'
$ver = Get-ChildItem $msvcRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty Name
$binDir = Join-Path $msvcRoot "$ver\bin\Hostx64\x64"
$sdkRoot = 'D:\Windows Kits\10'
$sdkVer = Get-ChildItem (Join-Path $sdkRoot 'Include') -Directory | Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty Name
$env:INCLUDE = (Join-Path $msvcRoot "$ver\include") + ';' + (Join-Path $sdkRoot "Include\$sdkVer\ucrt") + ';' + (Join-Path $sdkRoot "Include\$sdkVer\um") + ';' + (Join-Path $sdkRoot "Include\$sdkVer\shared")
$env:LIB = (Join-Path $msvcRoot "$ver\lib\x64") + ';' + (Join-Path $sdkRoot "Lib\$sdkVer\ucrt\x64") + ';' + (Join-Path $sdkRoot "Lib\$sdkVer\um\x64")
$src = Join-Path $PSScriptRoot 'launcher.c'
$outDir = Split-Path -Parent $Output
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
& (Join-Path $binDir 'cl.exe') /nologo /O2 /MT /W3 /utf-8 $src /Fe:$Output /link /SUBSYSTEM:CONSOLE user32.lib
if ($LASTEXITCODE -ne 0) { throw "cl.exe failed with exit code $LASTEXITCODE" }
Write-Host "Built $Output"
