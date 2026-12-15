[CmdletBinding()]
param(
    [string] $Sdk = $env:ANDROID_HOME,
    [string] $Jdk = $env:JAVA_HOME
)

$ErrorActionPreference = 'Stop'
$fallback = Join-Path $env:LOCALAPPDATA 'PrivacyDeskAndroidBuild'
if (-not $Sdk) { $Sdk = $env:ANDROID_SDK_ROOT }
if (-not $Sdk) { $Sdk = Join-Path $env:LOCALAPPDATA 'Android/Sdk' }
if (-not (Test-Path -LiteralPath $Sdk -PathType Container)) { $Sdk = Join-Path $fallback 'sdk' }
if (-not $Jdk) { $Jdk = Join-Path $fallback 'jdk' }
$Sdk = (Resolve-Path -LiteralPath $Sdk).Path
$Jdk = (Resolve-Path -LiteralPath $Jdk).Path
$tools = Get-ChildItem -LiteralPath (Join-Path $Sdk 'build-tools') -Directory |
    Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'apksigner.bat') } |
    Sort-Object Name -Descending | Select-Object -First 1 -ExpandProperty FullName
$androidJar = Get-ChildItem -LiteralPath (Join-Path $Sdk 'platforms') -Directory |
    Where-Object { $_.Name -match '^android-\d+$' } |
    Sort-Object { [int]($_.Name -replace '^android-', '') } -Descending |
    Select-Object -First 1 | ForEach-Object { Join-Path $_.FullName 'android.jar' }
if (-not $tools -or -not $androidJar) { throw 'Android SDK build tools and platform are required.' }

function Invoke-BuildTool([string] $Executable, [string[]] $ToolArgs) {
    & $Executable @ToolArgs
    if ($LASTEXITCODE -ne 0) { throw "Android build tool failed with exit code $LASTEXITCODE." }
}

$keyDirectory = Join-Path $env:LOCALAPPDATA 'ContactDeskBuild'
New-Item -ItemType Directory -Force -Path $keyDirectory | Out-Null
$keyPath = Join-Path $keyDirectory 'bridge-debug.jks'
if (-not (Test-Path -LiteralPath $keyPath -PathType Leaf)) {
    Invoke-BuildTool (Join-Path $Jdk 'bin/keytool.exe') @(
        '-genkeypair', '-keystore', $keyPath, '-storepass', 'android',
        '-keypass', 'android', '-alias', 'contactdeskdebug', '-dname', 'CN=ContactDesk Debug',
        '-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000', '-storetype', 'JKS'
    )
}

$previousJava = $env:JAVA_HOME
$tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
$temporary = Join-Path $tempRoot ('contactdesk-apk-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temporary | Out-Null
try {
    $env:JAVA_HOME = $Jdk
    $classes = Join-Path $temporary 'classes'
    $dex = Join-Path $temporary 'dex'
    New-Item -ItemType Directory -Path $classes, $dex | Out-Null
    $source = Join-Path $temporary 'MainActivity.java'
    $manifest = Join-Path $temporary 'AndroidManifest.xml'
    $unsigned = Join-Path $temporary 'unsigned.apk'
    $aligned = Join-Path $temporary 'aligned.apk'
    $signed = Join-Path $temporary 'contact-bridge.apk'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'MainActivity.java') -Destination $source
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'AndroidManifest.xml') -Destination $manifest
    Invoke-BuildTool (Join-Path $Jdk 'bin/javac.exe') @(
        '-encoding', 'UTF-8', '--release', '8', '-classpath', $androidJar, '-d', $classes, $source
    )
    $compiled = Get-ChildItem -LiteralPath $classes -File -Recurse -Filter '*.class' |
        Select-Object -ExpandProperty FullName
    Invoke-BuildTool (Join-Path $tools 'd8.bat') (@('--min-api', '26', '--lib', $androidJar, '--output', $dex) + @($compiled))
    Invoke-BuildTool (Join-Path $tools 'aapt2.exe') @('link', '--manifest', $manifest, '-I', $androidJar, '-o', $unsigned)
    Invoke-BuildTool (Join-Path $Jdk 'bin/jar.exe') @('uf', $unsigned, '-C', $dex, 'classes.dex')
    Invoke-BuildTool (Join-Path $tools 'zipalign.exe') @('-f', '4', $unsigned, $aligned)
    Invoke-BuildTool (Join-Path $tools 'apksigner.bat') @(
        'sign', '--ks', $keyPath, '--ks-key-alias', 'contactdeskdebug',
        '--ks-pass', 'pass:android', '--key-pass', 'pass:android', '--out', $signed, $aligned
    )
    Invoke-BuildTool (Join-Path $tools 'apksigner.bat') @('verify', '--verbose', $signed)
    Copy-Item -LiteralPath $signed -Destination (Join-Path $PSScriptRoot 'contact-bridge.apk') -Force
} finally {
    $env:JAVA_HOME = $previousJava
    $resolvedTemp = (Resolve-Path -LiteralPath $temporary).Path
    if ($resolvedTemp.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and
        (Split-Path -Leaf $resolvedTemp) -match '^contactdesk-apk-[0-9a-f]{32}$') {
        Remove-Item -LiteralPath $resolvedTemp -Recurse -Force
    }
}
