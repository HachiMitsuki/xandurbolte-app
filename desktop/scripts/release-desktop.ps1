#Requires -Version 7.0
<#
Builds the signed Windows installer of the desktop app and puts it where the server hands it out:
  public/downloads/Xandurbolte_x64-setup.exe        (installer)
  public/downloads/Xandurbolte_x64-setup.exe.sig    (signature)
  public/downloads/latest.json                      (update notice read by installed apps)

Steps: check the key -> build the receiver (receiver-rs) and copy it into src-tauri/binaries -> build with the signing key -> make sure no private paths are inside the app
       -> copy the files -> write latest.json.

- Raise "version" in src-tauri/tauri.conf.json before running (the app only updates to a NEWER version).
- The password is asked on screen and kept only in this process (it is removed at the end).
- Use only this script to make an installer that is handed to other people. A plain "npm run build" makes an
  installer that cannot update itself (no public key inside).

Run in PowerShell 7 (pwsh) from anywhere:
  pwsh -File <this folder>\release-desktop.ps1 -Notes "What changed (one line)"

Test-only parameters (-KeyPath, -OutputDir, -BaseUrl, -ExtraConfig, -CargoFeatures) are for trying the update
flow with a throw-away key. Never use them for a real release.
#>
param(
    [string]$KeyPath = (Join-Path $HOME '.xandurbolte-signing/updater.key'),
    [string]$Notes = '',
    [string]$OutputDir = '',
    [string]$BaseUrl = '',
    [string]$ExtraConfig = '',
    [string[]]$CargoFeatures = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$desktopDirectory = Split-Path -Parent $PSScriptRoot
$repositoryRoot = Split-Path -Parent $desktopDirectory
$tauriDirectory = Join-Path $desktopDirectory 'src-tauri'
$tauriCommand = Join-Path $desktopDirectory 'node_modules/.bin/tauri.cmd'
if (-not $OutputDir) { $OutputDir = Join-Path $repositoryRoot 'public/downloads' }
$publicKeyPath = "$KeyPath.pub"

function Stop-WithError([string]$Message) {
    Write-Output "ERROR: $Message"
    exit 1
}

# Test features (a fake Windows Hello, a local server) must never reach the folder that is handed out, nor the real key.
$handedOut = [IO.Path]::GetFullPath((Join-Path $repositoryRoot 'public'))
$realKeys = [IO.Path]::GetFullPath((Join-Path $HOME '.xandurbolte-signing'))
if (($CargoFeatures -match 'insecure') -and ([IO.Path]::GetFullPath($OutputDir).StartsWith($handedOut, 'OrdinalIgnoreCase') -or [IO.Path]::GetFullPath($KeyPath).StartsWith($realKeys, 'OrdinalIgnoreCase'))) {
    Stop-WithError 'A build with an insecure test feature needs its own -OutputDir and -KeyPath.'
}
if (-not (Test-Path -LiteralPath $KeyPath -PathType Leaf)) { Stop-WithError "Signing key not found: $KeyPath (make it with new-updater-key.ps1)" }
if (-not (Test-Path -LiteralPath $publicKeyPath -PathType Leaf)) { Stop-WithError "Public key not found: $publicKeyPath" }
if (-not (Test-Path -LiteralPath $tauriCommand)) { Stop-WithError 'Tauri CLI is not installed. Run "npm install" in the desktop folder first.' }

$configPath = Join-Path $tauriDirectory 'tauri.conf.json'
$config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
$version = [string]$config.version
$productName = [string]$config.productName
if ($ExtraConfig) {
    $extra = Get-Content -LiteralPath $ExtraConfig -Raw | ConvertFrom-Json
    if ($extra.PSObject.Properties['version']) { $version = [string]$extra.version }
    if ($extra.PSObject.Properties['productName']) { $productName = [string]$extra.productName }
}
if ($version -notmatch '^\d+\.\d+\.\d+$') { Stop-WithError "Unexpected version: $version" }

# The public key is read from the key pair itself, so the app always trusts the key that signs it.
$publicKey = (Get-Content -LiteralPath $publicKeyPath -Raw).Trim()
$overrideFile = Join-Path ([System.IO.Path]::GetTempPath()) ("xandurbolte-build-" + [Guid]::NewGuid().ToString('N') + '.json')
$override = @{
    bundle  = @{ createUpdaterArtifacts = $true }
    plugins = @{ updater = @{ pubkey = $publicKey } }
}
[System.IO.File]::WriteAllText($overrideFile, ($override | ConvertTo-Json -Depth 6), [System.Text.UTF8Encoding]::new($false))

$ownPassword = $false
$ownKeyVariable = $false
try {
    if ($null -eq $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
        $secure = Read-Host -Prompt 'Signing key password' -AsSecureString
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try {
            $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
        }
        $ownPassword = $true
    }
    $env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content -LiteralPath $KeyPath -Raw)
    $ownKeyVariable = $true

    # Keep this PC's folder names out of the program (panic messages and the debug-file path contain them).
    $flags = @(
        "--remap-path-prefix=$repositoryRoot=/xandurbolte",
        "--remap-path-prefix=$(Join-Path $HOME '.cargo')=/cargo",
        "--remap-path-prefix=$(Join-Path $HOME '.rustup')=/rustup",
        '-Clink-arg=/PDBALTPATH:%_PDB%'
    )
    $env:CARGO_ENCODED_RUSTFLAGS = ($flags -join [string][char]0x1f)

    # Build the receiver (receiver-rs) first and copy it where Tauri bundles it (externalBin).
    # The desktop app runs it with --setup for the "receive on this PC" button. Same path remap as the app.
    # The receiver also puts the C runtime inside itself (a clean Windows has no VCRUNTIME140.dll).
    # Only for the receiver: the app itself already links it statically through tauri-build.
    $receiverDirectory = Join-Path $repositoryRoot 'receiver-rs'
    $env:CARGO_ENCODED_RUSTFLAGS = (($flags + '-Ctarget-feature=+crt-static') -join [string][char]0x1f)
    Push-Location -LiteralPath $receiverDirectory
    try {
        & cargo build --release --locked
        $receiverExitCode = $LASTEXITCODE
    } finally {
        Pop-Location
        $env:CARGO_ENCODED_RUSTFLAGS = ($flags -join [string][char]0x1f)
    }
    if ($receiverExitCode -ne 0) { Stop-WithError 'The receiver build failed.' }
    $receiverBuilt = Join-Path $receiverDirectory 'target/release/xandurbolte-receiver-rs.exe'
    if (-not (Test-Path -LiteralPath $receiverBuilt -PathType Leaf)) { Stop-WithError "Receiver was not made: $receiverBuilt" }
    if ([System.Text.Encoding]::Latin1.GetString([System.IO.File]::ReadAllBytes($receiverBuilt)).Contains('XB_TEST_HELLO_KEY')) {
        Stop-WithError 'The receiver was built with the test feature (fake Windows Hello).'
    }
    $binariesDirectory = Join-Path $tauriDirectory 'binaries'
    [System.IO.Directory]::CreateDirectory($binariesDirectory) | Out-Null
    $receiverBundled = Join-Path $binariesDirectory 'xandurbolte-receiver-x86_64-pc-windows-msvc.exe'
    Copy-Item -LiteralPath $receiverBuilt -Destination $receiverBundled -Force

    $buildArguments = @('build', '--config', $overrideFile)
    if ($ExtraConfig) { $buildArguments += @('--config', $ExtraConfig) }
    if ($CargoFeatures.Count -gt 0) { $buildArguments += @('--features', ($CargoFeatures -join ',')) }

    Push-Location -LiteralPath $desktopDirectory
    try {
        & $tauriCommand @buildArguments
        $buildExitCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    if ($buildExitCode -ne 0) { Stop-WithError 'The build failed.' }
} finally {
    if ($ownPassword) { Remove-Item Env:\TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue }
    if ($ownKeyVariable) { Remove-Item Env:\TAURI_SIGNING_PRIVATE_KEY -ErrorAction SilentlyContinue }
    Remove-Item Env:\CARGO_ENCODED_RUSTFLAGS -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $overrideFile -Force -ErrorAction SilentlyContinue
}

$releaseDirectory = Join-Path $tauriDirectory 'target/release'
$bundleDirectory = Join-Path $releaseDirectory 'bundle/nsis'
$installerName = "${productName}_${version}_x64-setup.exe"
$installer = Join-Path $bundleDirectory $installerName
$signatureFile = "$installer.sig"
foreach ($path in @($installer, $signatureFile)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { Stop-WithError "Expected file was not made: $path" }
}

# Look for this PC's private strings inside the program (plain and UTF-16 forms). Fail before anything is copied.
$programs = @(Get-ChildItem -LiteralPath $releaseDirectory -Filter '*.exe' -File) + @(Get-Item -LiteralPath $installer) + @(Get-Item -LiteralPath $receiverBundled)
$needles = @($env:USERNAME, $HOME, $repositoryRoot, (Split-Path -Parent $repositoryRoot)) |
    Where-Object { $_ -and $_.Length -ge 3 } | Select-Object -Unique
$found = [System.Collections.Generic.List[string]]::new()
foreach ($program in $programs) {
    $text = [System.Text.Encoding]::Latin1.GetString([System.IO.File]::ReadAllBytes($program.FullName)).ToLowerInvariant()
    foreach ($needle in $needles) {
        $plain = $needle.ToLowerInvariant()
        $wide = (($plain.ToCharArray() | ForEach-Object { [string]$_ + [string][char]0 }) -join '')
        foreach ($candidate in @($plain, $wide)) {
            if ($text.IndexOf($candidate, [System.StringComparison]::Ordinal) -ge 0) {
                $found.Add("$($program.Name): contains a private string of length $($needle.Length)")
            }
        }
    }
}
if ($found.Count -gt 0) {
    $found | Select-Object -Unique | ForEach-Object { Write-Output "FOUND: $_" }
    Stop-WithError 'The program contains this PC''s folder or user names. Nothing was copied.'
}

# The programs must not need the Visual C++ runtime DLLs (a clean Windows does not have them; seen in Windows Sandbox).
$runtimePrograms = @(Get-ChildItem -LiteralPath $releaseDirectory -Filter '*.exe' -File) + @(Get-Item -LiteralPath $receiverBundled)
foreach ($program in $runtimePrograms) {
    $text = [System.Text.Encoding]::Latin1.GetString([System.IO.File]::ReadAllBytes($program.FullName)).ToLowerInvariant()
    foreach ($dll in @('vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll')) {
        if ($text.IndexOf($dll, [System.StringComparison]::Ordinal) -ge 0) {
            Stop-WithError "$($program.Name) needs $dll, which a clean Windows does not have. Nothing was copied."
        }
    }
}

[System.IO.Directory]::CreateDirectory($OutputDir) | Out-Null
Copy-Item -LiteralPath $installer -Destination (Join-Path $OutputDir 'Xandurbolte_x64-setup.exe') -Force
$signature = (Get-Content -LiteralPath $signatureFile -Raw).Trim()
[System.IO.File]::WriteAllText((Join-Path $OutputDir 'Xandurbolte_x64-setup.exe.sig'), $signature, [System.Text.UTF8Encoding]::new($false))

# The URL is relative on purpose: the server rewrites it to its own address (src/server/downloads.ts).
$installerUrl = if ($BaseUrl) { ($BaseUrl.TrimEnd('/')) + '/downloads/Xandurbolte_x64-setup.exe' } else { 'Xandurbolte_x64-setup.exe' }
$manifest = [ordered]@{
    version   = $version
    notes     = $Notes
    pub_date  = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
    platforms = [ordered]@{
        'windows-x86_64' = [ordered]@{ signature = $signature; url = $installerUrl }
    }
}
[System.IO.File]::WriteAllText((Join-Path $OutputDir 'latest.json'), ($manifest | ConvertTo-Json -Depth 6), [System.Text.UTF8Encoding]::new($false))

$hash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash
Write-Output "OK version=$version"
Write-Output "OK installer=$([math]::Round((Get-Item -LiteralPath $installer).Length / 1MB, 2)) MB sha256=$hash"
Write-Output "OK files written to: $OutputDir"
Write-Output 'NEXT: commit public/downloads, build the web part, and publish (see RELEASING.md).'
