param(
    [string]$Output,
    [switch]$Archive,
    [string]$ArchiveDestination
)

$ErrorActionPreference = 'Stop'
$electronVersion = '45.7.0'
$source = Split-Path -Parent $PSScriptRoot
$manifest = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($manifest.version -notmatch '^\d+\.\d+\.\d+$' -or -not $manifest.productName) { throw 'Invalid product name or version.' }
$releaseName = "Perelet-$($manifest.version)-win-x64"
if (-not $Output) { $Output = Join-Path $source "dist/$releaseName" }
$cache = Join-Path $env:LOCALAPPDATA 'ContactTransferBuild'
$file = "electron-v$electronVersion-win32-x64.zip"
$checks = Join-Path $cache "SHASUMS256-$electronVersion.txt"
$archivePath = Join-Path $cache $file
$release = "https://github.com/electron/electron/releases/download/v$electronVersion"
$target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Output)
& node (Join-Path $source 'build.mjs')
if ($LASTEXITCODE -ne 0) { throw 'Could not build offline page.' }
New-Item -ItemType Directory -Force -Path $cache | Out-Null

if (-not (Test-Path -LiteralPath $checks)) {
    & curl.exe -fsSL --retry 2 -o $checks "$release/SHASUMS256.txt"
    if ($LASTEXITCODE -ne 0) { throw 'Could not download Electron checksums.' }
}
$checkLine = Select-String -LiteralPath $checks -Pattern ('\s+\*?' + [regex]::Escape($file) + '$')
$expected = ($checkLine.Line -split '\s+')[0]
if ($expected -notmatch '^[a-fA-F0-9]{64}$') { throw 'Missing Electron checksum.' }

$currentHash = if (Test-Path -LiteralPath $archivePath) { (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash }
if ($currentHash -ne $expected) {
    $incoming = Join-Path $cache ($file + '.download-' + [guid]::NewGuid().ToString('N'))
    try {
        & curl.exe -fsSL --retry 2 -o $incoming "$release/$file"
        if ($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $incoming -Algorithm SHA256).Hash -ne $expected) {
            throw 'Electron archive download or integrity check failed.'
        }
        Move-Item -LiteralPath $incoming -Destination $archivePath -Force
    } finally {
        if (Test-Path -LiteralPath $incoming) { Remove-Item -LiteralPath $incoming }
    }
}

$parent = Split-Path -Parent $target
New-Item -ItemType Directory -Force -Path $parent | Out-Null
$staging = Join-Path $parent ('.contact-transfer-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $staging | Out-Null
$previous = $null

try {
    # Keep the application runtime and third-party notices, without Electron's demo.
    $electronFiles = @(
        'electron.exe', 'electron_wer.dll', 'chrome_100_percent.pak', 'chrome_200_percent.pak',
        'd3dcompiler_47.dll', 'dxcompiler.dll', 'ffmpeg.dll', 'icudtl.dat', 'resources.pak',
        'snapshot_blob.bin', 'v8_context_snapshot.bin', 'vk_swiftshader.dll',
        'vk_swiftshader_icd.json', 'vulkan-1.dll', 'locales/en-US.pak', 'locales/ru.pak',
        'LICENSE', 'LICENSES.chromium.html'
    )
    & tar.exe -xf $archivePath -C $staging @electronFiles
    if ($LASTEXITCODE -ne 0) { throw 'Could not extract Electron.' }
    Rename-Item -LiteralPath (Join-Path $staging 'electron.exe') -NewName 'Perelet.exe'
    $resources = Join-Path $staging 'resources'
    $appDir = Join-Path $resources 'app'
    $tools = Join-Path $resources 'tools'
    $renderer = Join-Path $appDir 'renderer'
    New-Item -ItemType Directory -Path $renderer, $tools | Out-Null
    $appFiles = @('main.cjs', 'preload.cjs', 'device-services.cjs', 'telegram-services.cjs',
        'iphone-services.cjs', 'iphone-usb.cjs', 'icloud-contacts.cjs', 'package.json', 'icon.ico', 'guide.txt')
    foreach ($entry in $appFiles) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $entry) -Destination $appDir
    }
    foreach ($entry in @('index.html', 'style.css', 'app.mjs', 'hero.png', 'mark.png')) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "renderer/$entry") -Destination $renderer
    }
    foreach ($entry in @('formats.mjs', 'matching.mjs', 'telegram_export.py')) {
        Copy-Item -LiteralPath (Join-Path $source $entry) -Destination $appDir
    }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'android-helper/contact-bridge.apk') -Destination (Join-Path $tools 'contactdesk-android.apk')
    $iosFiles = @(
        'ios-helper/README.md', 'ios-helper/ContactBridge.xcodeproj/project.pbxproj',
        'ios-helper/ContactBridge/ContactBook.swift', 'ios-helper/ContactBridge/ContactBridgeApp.swift',
        'ios-helper/ContactBridge/USBServer.swift'
    )
    foreach ($entry in $iosFiles) {
        $dest = Join-Path $tools $entry
        New-Item -ItemType Directory -Path (Split-Path -Parent $dest) -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot $entry) -Destination $dest
    }
    $telegramRuntime = Join-Path $tools 'telegram-runtime'
    & (Join-Path $PSScriptRoot 'prepare-telegram.ps1') -Destination $telegramRuntime | Out-Null
    # Keep upstream Electron bytes intact. The app supplies its own window title and icon.
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'guide.txt') -Destination $staging
    Copy-Item -LiteralPath (Join-Path $source 'Perelet.html') -Destination $staging
    New-Item -ItemType File -Path (Join-Path $staging '.contact-transfer-build') | Out-Null

    if (Test-Path -LiteralPath $target) {
        if (-not (Test-Path -LiteralPath (Join-Path $target '.contact-transfer-build'))) {
            throw 'Choose an empty output path or an existing Contact Transfer build.'
        }
        $previous = Join-Path $parent ('.contact-transfer-old-' + [guid]::NewGuid().ToString('N'))
        Move-Item -LiteralPath $target -Destination $previous
    }
    Move-Item -LiteralPath $staging -Destination $target
} finally {
    if ($previous -and (Test-Path -LiteralPath $previous)) {
        if (-not (Test-Path -LiteralPath $target)) {
            Move-Item -LiteralPath $previous -Destination $target
        } else {
            $resolved = (Resolve-Path -LiteralPath $previous).Path
            if ((Split-Path -Parent $resolved) -eq $parent -and (Split-Path -Leaf $resolved) -match '^\.contact-transfer-old-[a-f0-9]{32}$') {
                Remove-Item -LiteralPath $resolved -Recurse -Force
            }
        }
    }
    if (Test-Path -LiteralPath $staging) {
        $resolved = (Resolve-Path -LiteralPath $staging).Path
        if ((Split-Path -Parent $resolved) -eq $parent -and (Split-Path -Leaf $resolved) -match '^\.contact-transfer-[a-f0-9]{32}$') {
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
}

if ($Archive) {
    $package = if ($ArchiveDestination) { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($ArchiveDestination) }
        else { Join-Path $parent "$releaseName.zip" }
    $targetLeaf = Split-Path -Leaf $target
    & tar.exe -a -cf $package -C $parent $targetLeaf
    if ($LASTEXITCODE -ne 0) { throw 'Could not create ZIP archive.' }
    Write-Output $package
}
Write-Output (Join-Path $target 'Perelet.exe')
