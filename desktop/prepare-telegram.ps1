[CmdletBinding()]
param([string] $Destination)

$ErrorActionPreference = 'Stop'
$cache = Join-Path $env:LOCALAPPDATA 'ContactTransferBuild/telegram-runtime'
New-Item -ItemType Directory -Force -Path $cache | Out-Null
$cache = (Resolve-Path -LiteralPath $cache).Path
$runtime = Join-Path $cache 'runtime'
$version = '3.14.11'
$archiveName = "python-$version-embeddable-amd64.zip"
$archive = Join-Path $cache $archiveName
# Published for this exact filename in the Python Windows release manifest and SPDX document.
# https://www.python.org/ftp/python/3.14.11/windows-3.14.11.json
$archiveHash = '516a66eb4ac3e0ae7d3ec16ae637f7857b4e7e50bfd7655a66a3c483cfbc8c47'
$helper = Join-Path (Split-Path -Parent $PSScriptRoot) 'telegram_export.py'
$check = 'import sys, telethon, pyaes, rsa, pyasn1; assert sys.version_info[:3] == (3, 14, 11); assert telethon.__version__ == ''1.46.0''; assert sys.flags.isolated'
$marker = 'python-3.14.11-x64_telethon-1.46.0_pyaes-1.6.1_rsa-4.9.1_pyasn1-0.6.5'

function Test-Runtime([string] $Folder) {
    $interpreter = Join-Path $Folder 'python.exe'
    if (-not (Test-Path -LiteralPath $interpreter -PathType Leaf)) { return $false }
    & $interpreter -I -B -c $check
    if ($LASTEXITCODE -ne 0) { return $false }
    & $interpreter -I -B -X utf8 $helper --help | Out-Null
    return ($LASTEXITCODE -eq 0)
}

function Copy-TelegramRuntime([string] $Folder) {
    # The cache can also contain launcher executables, local sessions or bytecode.
    # Ship only the embedded interpreter and files listed by the four pinned packages.
    $files = @(
        'python.exe', 'python314.dll', 'python3.dll', 'python314.zip', 'python314._pth', 'LICENSE.txt',
        'vcruntime140.dll', 'vcruntime140_1.dll', 'libcrypto-3.dll', 'libffi-8.dll', 'libssl-3.dll',
        'libtommath.dll', 'sqlite3.dll', 'pyexpat.pyd', 'select.pyd', 'unicodedata.pyd',
        '_asyncio.pyd', '_bz2.pyd', '_ctypes.pyd', '_decimal.pyd', '_elementtree.pyd',
        '_hashlib.pyd', '_lzma.pyd', '_multiprocessing.pyd', '_overlapped.pyd', '_queue.pyd',
        '_socket.pyd', '_sqlite3.pyd', '_ssl.pyd', '_uuid.pyd', '_wmi.pyd', '_zoneinfo.pyd', '_zstd.pyd'
    )
    New-Item -ItemType Directory -Path $Folder | Out-Null
    foreach ($entry in $files) {
        Copy-Item -LiteralPath (Join-Path $runtime $entry) -Destination $Folder
    }
    $packages = Join-Path $runtime 'Lib/site-packages'
    foreach ($package in @('telethon-1.46.0', 'pyaes-1.6.1', 'rsa-4.9.1', 'pyasn1-0.6.5')) {
        $module = $package.Split('-')[0]
        $metadata = "$package.dist-info"
        $record = Join-Path $packages "$metadata/RECORD"
        foreach ($row in (Import-Csv -LiteralPath $record -Header 'File', 'Hash', 'Size' -Encoding UTF8)) {
            $entry = $row.File
            if ($entry -notmatch "^$module/(?:[A-Za-z0-9_]+/)*[A-Za-z0-9_]+\.py$" -and
                $entry -notmatch ("^" + [regex]::Escape($metadata) + '/(?:METADATA|(?:licenses/)?LICENSE(?:\.txt|\.rst)?)$')) {
                continue
            }
            $dest = Join-Path $Folder "Lib/site-packages/$entry"
            [IO.Directory]::CreateDirectory((Split-Path -Parent $dest)) | Out-Null
            Copy-Item -LiteralPath (Join-Path $packages $entry) -Destination $dest
        }
    }
    if (-not (Test-Runtime $Folder)) { throw 'Packaged Telegram runtime smoke test failed.' }
}

$guard = [System.IO.File]::Open(
    (Join-Path $cache 'prepare.lock'), [System.IO.FileMode]::OpenOrCreate,
    [System.IO.FileAccess]::Write, [System.IO.FileShare]::None
)
$staging = $null
try {
    $signature = Join-Path $runtime 'contactdesk-telegram.version'
    if ((Test-Path -LiteralPath $signature -PathType Leaf) -and
        ((Get-Content -LiteralPath $signature -Raw).Trim() -eq $marker) -and
        (Test-Runtime $runtime)) {
        if ($Destination) { Copy-TelegramRuntime $Destination; return $Destination }
        return $runtime
    }

    $staging = Join-Path $cache ('stage-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $staging | Out-Null
    if (-not (Test-Path -LiteralPath $archive -PathType Leaf) -or
        (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $archiveHash) {
        $download = Join-Path $staging $archiveName
        Invoke-WebRequest -UseBasicParsing -Uri "https://www.python.org/ftp/python/$version/$archiveName" -OutFile $download
        if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $archiveHash) {
            throw 'The downloaded Python ZIP did not match the SHA-256 published by Python.org.'
        }
        Move-Item -LiteralPath $download -Destination $archive -Force
    }

    $payload = Join-Path $staging 'runtime'
    Expand-Archive -LiteralPath $archive -DestinationPath $payload
    # Keep imports isolated from the user's system and avoid executing third-party .pth hooks.
    @('python314.zip', '.', 'Lib\site-packages') |
        Set-Content -LiteralPath (Join-Path $payload 'python314._pth') -Encoding Ascii
    $packages = Join-Path $payload 'Lib/site-packages'
    $requirements = Join-Path $staging 'requirements.txt'
    # Hashes are published in each release's PyPI JSON metadata.
    @(
        'Telethon==1.46.0 --hash=sha256:c56e55e4a1f95fde556fe13459a542fc758e8ba501c0bf76f2fc5d8409fa81cb',
        'pyaes==1.6.1 --hash=sha256:02c1b1405c38d3c370b085fb952dd8bea3fadcee6411ad99f312cc129c536d8f',
        'rsa==4.9.1 --hash=sha256:68635866661c6836b8d39430f97a996acbd61bfa49406748ea243539fe239762',
        'pyasn1==0.6.5 --hash=sha256:4017b0fce125096b8573b39c989fdb1a4b19cf761e683398184550fea0e66587'
    ) | Set-Content -LiteralPath $requirements -Encoding Ascii
    $pipArguments = @(
        '-3.12', '-m', 'pip', '--isolated', '--disable-pip-version-check', 'install',
        '--index-url', 'https://pypi.org/simple', '--no-deps', '--no-compile', '--no-warn-script-location',
        '--cache-dir', (Join-Path $cache 'pip-cache'), '--require-hashes', '--target', $packages,
        '--requirement', $requirements
    )
    if ($env:RUNNER_OS -eq 'Windows' -and $env:GITHUB_ACTIONS -eq 'true') {
        & python @($pipArguments[1..($pipArguments.Length - 1)]) | Out-Host
    } else {
        & py @pipArguments | Out-Host
    }
    if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the pinned Telegram libraries.' }
    if (-not (Test-Runtime $payload)) { throw 'The portable Telegram runtime smoke test failed.' }
    Set-Content -LiteralPath (Join-Path $payload 'contactdesk-telegram.version') -Value $marker -Encoding Ascii

    $previous = Join-Path $staging 'previous'
    if (Test-Path -LiteralPath $runtime) {
        Move-Item -LiteralPath $runtime -Destination $previous
    }
    try {
        Move-Item -LiteralPath $payload -Destination $runtime
    } catch {
        if (Test-Path -LiteralPath $previous) {
            Move-Item -LiteralPath $previous -Destination $runtime
        }
        throw
    }
    if ($Destination) { Copy-TelegramRuntime $Destination; return $Destination }
    return $runtime
} finally {
    $guard.Dispose()
    if ($staging -and (Test-Path -LiteralPath $staging -PathType Container)) {
        $verifiedStage = Get-Item -LiteralPath $staging
        if ($verifiedStage.Parent.FullName -eq $cache -and $verifiedStage.Name -match '^stage-[0-9a-f]{32}$') {
            Remove-Item -LiteralPath $verifiedStage.FullName -Recurse -Force
        }
    }
}
