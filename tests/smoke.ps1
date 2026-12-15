param([string]$Build, [string]$Results)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$version = (Get-Content (Join-Path $root 'desktop/package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
if (-not $Build) { $Build = Join-Path $root "dist/Perelet-$version-win-x64" }
if (-not $Results) { $Results = Join-Path $root 'dist/qa' }
$Build = (Resolve-Path -LiteralPath $Build).Path
$Results = (New-Item -ItemType Directory -Force -Path $Results).FullName
$tempRoot = $Results.TrimEnd('\')
$run = Join-Path $tempRoot ('Perelet-Test-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $run | Out-Null
try {
    # Test the packaged modules in a disposable copy. No device services are started.
    foreach ($entry in Get-ChildItem -LiteralPath $Build -File) {
        Copy-Item -LiteralPath $entry.FullName -Destination $run
    }
    Copy-Item -LiteralPath (Join-Path $Build 'locales') -Recurse -Destination $run
    $appDir = Join-Path $run 'resources/app'
    New-Item -ItemType Directory -Path $appDir | Out-Null
    Copy-Item -LiteralPath (Join-Path $Build 'resources/app') -Destination (Join-Path $appDir 'product') -Recurse
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'smoke.cjs') -Destination $appDir
    Set-Content -LiteralPath (Join-Path $appDir 'package.json') -Encoding Ascii -Value '{"name":"perelet-qa","version":"1.0.0","main":"smoke.cjs"}'
    $proc = Start-Process -FilePath (Join-Path $run 'Perelet.exe') -WindowStyle Hidden -PassThru -WorkingDirectory $run -ArgumentList @('--force-device-scale-factor=1', ('--user-data-dir="' + (Join-Path $run 'profile') + '"'))
    if (-not $proc.WaitForExit(60000)) { $proc.Kill(); throw 'Electron smoke test timed out' }
    foreach ($entry in @('smoke.txt','home.png','review.png')) {
        $file = Join-Path $run $entry
        if (Test-Path -LiteralPath $file) { Copy-Item -LiteralPath $file -Destination $Results -Force }
    }
    $report = Join-Path $run 'smoke.txt'
    if (-not (Test-Path -LiteralPath $report)) { throw 'No report from Electron' }
    Get-Content -LiteralPath $report -Encoding UTF8
    if ($proc.ExitCode -ne 0 -or (Get-Content -LiteralPath $report -Tail 1) -ne 'PASS') { throw 'Smoke test failed' }
} finally {
    $resolved = (Resolve-Path -LiteralPath $run).Path
    if ((Split-Path -Parent $resolved) -eq $tempRoot -and (Split-Path -Leaf $resolved) -match '^Perelet-Test-[a-f0-9]{32}$') {
        Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction SilentlyContinue
    }
}
