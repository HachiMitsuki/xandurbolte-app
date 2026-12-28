#Requires -Version 7.0
<#
Builds the Windows receiver (receiver-rs) and puts it where the server hands it out:
  public/downloads/xandurbolte-receiver-x64.exe     (Windows receiver)
  public/downloads/xandurbolte-receiver-macos       (Mac receiver, universal; only when -MacArtifactDir is given)
  public/downloads/receiver.json                    (version + SHA-256 table read by the setup instructions)

Steps: build (private paths remapped) -> make sure no private paths are inside the program
       -> check the Mac file (SHA-256 and Mach-O magic) -> copy the files -> write receiver.json.

The Mac file is built by the GitHub Actions workflow receiver-macos.yml in the public repository
(a Mac program can only be built on a Mac). Download its artifact "receiver-macos" and pass the folder:
  gh run download <run-id> -R HachiMitsuki/xandurbolte-app -n receiver-macos -D <folder>
  pwsh -File scripts/release-receiver.ps1 -MacArtifactDir <folder>

Without -MacArtifactDir the Mac file and its row in receiver.json stay as they are.
-DryRun builds and checks only. It copies nothing and writes nothing.
It never touches the receiver that runs on this PC (%LOCALAPPDATA%\xandurbolte-receiver).
#>
param(
    [string]$MacArtifactDir = '',
    [string]$OutputDir = '',
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$repositoryRoot = Split-Path -Parent $PSScriptRoot
$receiverDirectory = Join-Path $repositoryRoot 'receiver-rs'
if (-not $OutputDir) { $OutputDir = Join-Path $repositoryRoot 'public/downloads' }
$windowsFileName = 'xandurbolte-receiver-x64.exe'
$macFileName = 'xandurbolte-receiver-macos'

function Stop-WithError([string]$Message) {
    Write-Output "ERROR: $Message"
    exit 1
}

function Get-FileSha256Lower([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

$cargoToml = Get-Content -LiteralPath (Join-Path $receiverDirectory 'Cargo.toml') -Raw
$versionMatch = [regex]::Match($cargoToml, '(?m)^version\s*=\s*"(\d+\.\d+\.\d+)"')
if (-not $versionMatch.Success) { Stop-WithError 'Could not read version from receiver-rs/Cargo.toml' }
$version = $versionMatch.Groups[1].Value
$binMatch = [regex]::Match($cargoToml, '(?ms)^\[\[bin\]\]\s*name\s*=\s*"([^"]+)"')
if (-not $binMatch.Success) { Stop-WithError 'Could not read the program name from receiver-rs/Cargo.toml' }
$binaryName = $binMatch.Groups[1].Value

# 1. Windows build. Keep this PC's folder names out of the program (panic messages and the debug-file path contain them).
try {
    $flags = @(
        "--remap-path-prefix=$repositoryRoot=/xandurbolte",
        "--remap-path-prefix=$(Join-Path $HOME '.cargo')=/cargo",
        "--remap-path-prefix=$(Join-Path $HOME '.rustup')=/rustup",
        '-Clink-arg=/PDBALTPATH:%_PDB%',
        # Put the C runtime inside the program. A clean Windows has no VCRUNTIME140.dll (seen in Windows Sandbox).
        '-Ctarget-feature=+crt-static'
    )
    $env:CARGO_ENCODED_RUSTFLAGS = ($flags -join [string][char]0x1f)
    Push-Location -LiteralPath $receiverDirectory
    try {
        & cargo build --release --locked --offline
        $buildExitCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($buildExitCode -ne 0) { Stop-WithError 'The build failed.' }
} finally {
    Remove-Item Env:\CARGO_ENCODED_RUSTFLAGS -ErrorAction SilentlyContinue
}

$builtProgram = Join-Path $receiverDirectory "target/release/$binaryName.exe"
if (-not (Test-Path -LiteralPath $builtProgram -PathType Leaf)) { Stop-WithError "Expected file was not made: $builtProgram" }

# 2. Look for this PC's private strings inside the program (plain and UTF-16 forms). Fail before anything is copied.
$needles = @($env:USERNAME, $HOME, $repositoryRoot, (Split-Path -Parent $repositoryRoot)) |
    Where-Object { $_ -and $_.Length -ge 3 } | Select-Object -Unique
$found = [System.Collections.Generic.List[string]]::new()
$text = [System.Text.Encoding]::Latin1.GetString([System.IO.File]::ReadAllBytes($builtProgram)).ToLowerInvariant()
foreach ($needle in $needles) {
    $plain = $needle.ToLowerInvariant()
    $wide = (($plain.ToCharArray() | ForEach-Object { [string]$_ + [string][char]0 }) -join '')
    foreach ($candidate in @($plain, $wide)) {
        if ($text.IndexOf($candidate, [System.StringComparison]::Ordinal) -ge 0) {
            $found.Add("$binaryName.exe: contains a private string of length $($needle.Length)")
        }
    }
}
if ($found.Count -gt 0) {
    $found | Select-Object -Unique | ForEach-Object { Write-Output "FOUND: $_" }
    Stop-WithError 'The program contains this PC''s folder or user names. Nothing was copied.'
}
# The fake Windows Hello of the tests (feature insecure-test-hello) must never be handed out.
if ($text.Contains('xb_test_hello_key')) { Stop-WithError 'The program was built with the test feature (fake Windows Hello). Nothing was copied.' }
# 2b. The program must not need the Visual C++ runtime DLLs (a clean Windows does not have them).
$runtimeText = [System.Text.Encoding]::Latin1.GetString([System.IO.File]::ReadAllBytes($builtProgram)).ToLowerInvariant()
foreach ($dll in @('vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll')) {
    if ($runtimeText.IndexOf($dll, [System.StringComparison]::Ordinal) -ge 0) {
        Stop-WithError "$binaryName.exe needs $dll, which a clean Windows does not have. Build with -Ctarget-feature=+crt-static. Nothing was copied."
    }
}
$windowsSha = Get-FileSha256Lower $builtProgram

# 3. Mac file (only when given). Check the SHA-256 against the .sha256 file and the Mach-O magic.
$macSource = ''
$macSha = ''
if ($MacArtifactDir) {
    $macSource = Join-Path $MacArtifactDir $macFileName
    $macShaFile = Join-Path $MacArtifactDir "$macFileName.sha256"
    foreach ($path in @($macSource, $macShaFile)) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { Stop-WithError "Mac artifact file not found: $path" }
    }
    $expectedMatch = [regex]::Match((Get-Content -LiteralPath $macShaFile -Raw), '^\s*([0-9A-Fa-f]{64})(\s|$)')
    if (-not $expectedMatch.Success) { Stop-WithError 'The .sha256 file is not in the "<64 hex>  <name>" form.' }
    $macSha = Get-FileSha256Lower $macSource
    if ($macSha -ne $expectedMatch.Groups[1].Value.ToLowerInvariant()) {
        Stop-WithError 'The Mac file does not match its .sha256 file. Nothing was copied.'
    }
    $head = [byte[]]::new(4)
    $stream = [System.IO.File]::OpenRead($macSource)
    try {
        $read = $stream.Read($head, 0, 4)
    } finally {
        $stream.Dispose()
    }
    $headHex = ($head | ForEach-Object { $_.ToString('X2') }) -join ' '
    # CA FE BA BE = universal (fat) file, CF FA ED FE = 64-bit Mach-O (little endian), FE ED FA CF = 64-bit Mach-O (big endian)
    if ($read -ne 4 -or $headHex -notin @('CA FE BA BE', 'CF FA ED FE', 'FE ED FA CF')) {
        Stop-WithError "The Mac file does not start like a Mac program (first bytes: $headHex). Nothing was copied."
    }
}

# 4. Decide the Mac row of receiver.json (given file, or the row that is already there).
$manifestPath = Join-Path $OutputDir 'receiver.json'
$macRowSha = $macSha
if (-not $MacArtifactDir -and (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    try {
        $existing = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
        $row = $existing.files.'macos-universal'
        if ($row -and ([string]$row.sha256) -match '^[0-9a-f]{64}$') { $macRowSha = [string]$row.sha256 }
    } catch {
        Stop-WithError 'The existing receiver.json could not be read.'
    }
}

$files = [ordered]@{ 'windows-x64' = [ordered]@{ file = $windowsFileName; sha256 = $windowsSha } }
if ($macRowSha) { $files['macos-universal'] = [ordered]@{ file = $macFileName; sha256 = $macRowSha } }
$manifest = [ordered]@{ version = $version; files = $files }

if (-not $DryRun) {
    [System.IO.Directory]::CreateDirectory($OutputDir) | Out-Null
    Copy-Item -LiteralPath $builtProgram -Destination (Join-Path $OutputDir $windowsFileName) -Force
    if ($MacArtifactDir) { Copy-Item -LiteralPath $macSource -Destination (Join-Path $OutputDir $macFileName) -Force }
    [System.IO.File]::WriteAllText($manifestPath, (($manifest | ConvertTo-Json -Depth 6) + "`n"), [System.Text.UTF8Encoding]::new($false))
}

Write-Output "OK version=$version"
Write-Output "OK windows sha256=$windowsSha"
if ($macRowSha) { Write-Output "OK macos sha256=$macRowSha" } else { Write-Output 'SKIP macos' }
if ($DryRun) { Write-Output 'DRYRUN: nothing was copied or written.' }
Write-Output 'NEXT: commit public/downloads (see RELEASING.md)'
