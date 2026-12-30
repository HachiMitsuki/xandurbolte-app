#Requires -Version 7.0
<#
Builds the signed Windows installer of the desktop app and puts it where the server hands it out:
  public/downloads/Xandurbolte_x64-setup.exe        (installer)
  public/downloads/Xandurbolte_x64-setup.exe.sig    (signature)
  public/downloads/latest.json                      (update notice read by installed apps)

Steps: check the key and the password -> build the receiver (receiver-rs) and copy it into src-tauri/binaries -> build the app
       -> make sure no private paths are inside -> sign the finished installer -> check the signature with the public key
       -> copy the files -> write latest.json.

The build needs only the PUBLIC key (desktop/updater.key.pub, not a secret). The signing key is used after it, by "tauri signer sign", so the build programs of
the parts never see the key or the password. The two halves can also be run apart (build and test first, sign later):
  release-desktop.ps1 -BuildOnly [-OutputDir <folder>]
      writes the unsigned installer and build.json (version, SHA-256); default folder: .cache/desktop-build
  release-desktop.ps1 -SignOnly [-BuildDir <that folder>] -Notes "..."
      signs exactly that installer (the SHA-256 must be the one in build.json)

- Raise "version" in src-tauri/tauri.conf.json before running (the app only updates to a NEWER version).
- The password is asked on screen, tried at once on a small file, and kept only in this process (removed at the end).
- Use only this script to make an installer that is handed to other people. A plain "npm run build" makes an
  installer that cannot update itself (no public key inside).

Run in PowerShell 7 (pwsh) from anywhere:
  pwsh -File <this folder>\release-desktop.ps1 -Notes "What changed (one line)"

Test-only parameters (-KeyPath, -PublicKeyPath, -OutputDir, -BaseUrl, -ExtraConfig, -CargoFeatures) are for trying the update
flow with a throw-away key. Never use them for a real release.
#>
param(
    [string]$KeyPath = (Join-Path $HOME '.xandurbolte-signing/updater.key'),
    [string]$PublicKeyPath = '',
    [switch]$BuildOnly,
    [switch]$SignOnly,
    [string]$BuildDir = '',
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
$verifyScript = Join-Path $PSScriptRoot 'verify-signature.mjs'
if (-not $BuildDir) { $BuildDir = Join-Path $repositoryRoot '.cache/desktop-build' }
if (-not $OutputDir) { $OutputDir = if ($BuildOnly) { $BuildDir } else { Join-Path $repositoryRoot 'public/downloads' } }
if (-not $PublicKeyPath) { $PublicKeyPath = Join-Path $desktopDirectory 'updater.key.pub' }

# Write-Host: the text must reach the screen even from a function whose result is stored.
function Stop-WithError([string]$Message) {
    Write-Host "ERROR: $Message"
    exit 1
}

# Test features (a fake Windows Hello, a local server) must never reach the folder that is handed out, nor the real key.
$handedOut = [IO.Path]::GetFullPath((Join-Path $repositoryRoot 'public'))
$realKeys = [IO.Path]::GetFullPath((Join-Path $HOME '.xandurbolte-signing'))
if (($CargoFeatures -match 'insecure') -and ([IO.Path]::GetFullPath($OutputDir).StartsWith($handedOut, 'OrdinalIgnoreCase') -or [IO.Path]::GetFullPath($KeyPath).StartsWith($realKeys, 'OrdinalIgnoreCase'))) {
    Stop-WithError 'A build with an insecure test feature needs its own -OutputDir and -KeyPath.'
}
if ($BuildOnly -and $SignOnly) { Stop-WithError 'Use only one of -BuildOnly and -SignOnly.' }
if ($BuildOnly -and [IO.Path]::GetFullPath($OutputDir).StartsWith($handedOut, 'OrdinalIgnoreCase')) { Stop-WithError 'An unsigned installer must not go into the folder that is handed out.' }
if (-not $BuildOnly -and -not (Test-Path -LiteralPath $KeyPath -PathType Leaf)) { Stop-WithError "Signing key not found: $KeyPath (make it with new-updater-key.ps1)" }
if (-not (Test-Path -LiteralPath $PublicKeyPath -PathType Leaf)) { Stop-WithError "Public key not found: $PublicKeyPath" }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Stop-WithError 'node is not installed.' }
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

# Builds the receiver and the app, looks inside the programs, and returns the path of the (unsigned) installer.
function Build-Installer {
    # Keep this PC's folder names out of the program (panic messages and the debug-file path contain them).
    $flags = @(
        "--remap-path-prefix=$repositoryRoot=/xandurbolte",
        "--remap-path-prefix=$(Join-Path $HOME '.cargo')=/cargo",
        "--remap-path-prefix=$(Join-Path $HOME '.rustup')=/rustup",
        '-Clink-arg=/PDBALTPATH:%_PDB%'
    )
    # Build the receiver (receiver-rs) first and copy it where Tauri bundles it (externalBin).
    # The desktop app runs it with --setup for the "receive on this PC" button. Same path remap as the app.
    # The receiver also puts the C runtime inside itself (a clean Windows has no VCRUNTIME140.dll).
    # Only for the receiver: the app itself already links it statically through tauri-build.
    $receiverDirectory = Join-Path $repositoryRoot 'receiver-rs'
    $binariesDirectory = Join-Path $tauriDirectory 'binaries'
    $receiverBundled = Join-Path $binariesDirectory 'xandurbolte-receiver-x86_64-pc-windows-msvc.exe'
    try {
        $env:CARGO_ENCODED_RUSTFLAGS = (($flags + '-Ctarget-feature=+crt-static') -join [string][char]0x1f)
        Push-Location -LiteralPath $receiverDirectory
        try { & cargo build --release --locked | Out-Host; $receiverExitCode = $LASTEXITCODE } finally { Pop-Location }
        if ($receiverExitCode -ne 0) { Stop-WithError 'The receiver build failed.' }
        $receiverBuilt = Join-Path $receiverDirectory 'target/release/xandurbolte-receiver-rs.exe'
        if (-not (Test-Path -LiteralPath $receiverBuilt -PathType Leaf)) { Stop-WithError "Receiver was not made: $receiverBuilt" }
        if ([System.Text.Encoding]::Latin1.GetString([System.IO.File]::ReadAllBytes($receiverBuilt)).Contains('XB_TEST_HELLO_KEY')) {
            Stop-WithError 'The receiver was built with the test feature (fake Windows Hello).'
        }
        [System.IO.Directory]::CreateDirectory($binariesDirectory) | Out-Null
        Copy-Item -LiteralPath $receiverBuilt -Destination $receiverBundled -Force

        $buildArguments = @('build', '--config', $overrideFile)
        if ($ExtraConfig) { $buildArguments += @('--config', $ExtraConfig) }
        if ($CargoFeatures.Count -gt 0) { $buildArguments += @('--features', ($CargoFeatures -join ',')) }
        $env:CARGO_ENCODED_RUSTFLAGS = ($flags -join [string][char]0x1f)
        Push-Location -LiteralPath $desktopDirectory
        try { & $tauriCommand @buildArguments | Out-Host; $buildExitCode = $LASTEXITCODE } finally { Pop-Location }
        if ($buildExitCode -ne 0) { Stop-WithError 'The build failed.' }
    } finally {
        Remove-Item Env:\CARGO_ENCODED_RUSTFLAGS -ErrorAction SilentlyContinue
    }

    $releaseDirectory = Join-Path $tauriDirectory 'target/release'
    $bundleDirectory = Join-Path $releaseDirectory 'bundle/nsis'
    $installerName = "${productName}_${version}_x64-setup.exe"
    $installer = Join-Path $bundleDirectory $installerName
    if (-not (Test-Path -LiteralPath $installer -PathType Leaf)) { Stop-WithError "Expected file was not made: $installer" }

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
        $found | Select-Object -Unique | ForEach-Object { Write-Host "FOUND: $_" }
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
    if ([string](& node $verifyScript --key-in (Join-Path $releaseDirectory 'xandurbolte-desktop.exe')) -cne $publicKey) {
        Stop-WithError 'The app does not hold exactly this public key (it could never update itself).'
    }
    return $installer
}

# Signs one file with the key; writes "<file>.sig". The key itself is read from its file by the Tauri CLI.
function Invoke-Sign([string]$File) {
    $lines = @(& $tauriCommand signer sign --private-key-path $KeyPath --app-version $version $File 2>&1 | ForEach-Object { "$_" })
    $script:signLines = $lines
    return ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath "$File.sig" -PathType Leaf))
}

# The check must have said "OK": an exit code alone would also be 0 if the check never ran.
function Test-Signature([string]$File) {
    $lines = @(& node $verifyScript $PublicKeyPath $File "$File.sig" $version 2>&1 | ForEach-Object { "$_" })
    $code = $LASTEXITCODE
    $lines | Out-Host
    return ($code -eq 0 -and ($lines -join "`n") -like '*OK signature*')
}

$keyLines = @(& node $verifyScript --key $PublicKeyPath 2>&1 | ForEach-Object { "$_" })
if ($LASTEXITCODE -ne 0 -or -not $keyLines.Count) { Stop-WithError "Not a public key: $PublicKeyPath" }
$keyLines | Out-Host
$publicKey = (Get-Content -LiteralPath $PublicKeyPath -Raw).Trim()
# With the real public key inside, a build with a test feature (a fake Windows Hello, a local server) could later be signed with the real key.
if (($CargoFeatures -match 'insecure') -and $publicKey -ceq (Get-Content -LiteralPath (Join-Path $desktopDirectory 'updater.key.pub') -Raw).Trim()) {
    Stop-WithError 'A build with an insecure test feature must not hold the real public key. Give the public half of a throw-away key with -PublicKeyPath.'
}
$ownPassword = $false
$overrideFile = ''
$trialFile = ''
try {
    if (-not $BuildOnly) {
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
        # A wrong password or a key that is not the pair of the public key is found now, not after the build.
        $trialFile = Join-Path ([System.IO.Path]::GetTempPath()) ('xandurbolte-sign-' + [Guid]::NewGuid().ToString('N') + '.txt')
        [System.IO.File]::WriteAllText($trialFile, 'trial')
        if (-not (Invoke-Sign $trialFile)) {
            $reason = [string]($signLines | Where-Object { $_.Trim() } | Select-Object -Last 1)
            if ($reason -like '*Wrong password for that key*') { Stop-WithError 'Wrong password for this key.' }
            Stop-WithError "Could not sign with this key. $reason"
        }
        if (-not (Test-Signature $trialFile)) { Stop-WithError 'This key is not the pair of the public key inside the app.' }
    }

    if ($SignOnly) {
        $built = Get-Content -LiteralPath (Join-Path $BuildDir 'build.json') -Raw | ConvertFrom-Json
        $installer = Join-Path $BuildDir ([string]$built.file)
        if ([string]$built.version -ne $version) { Stop-WithError "The built installer is version $($built.version), not $version." }
        if ((Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash -ne [string]$built.sha256) { Stop-WithError 'The installer is not the one that was built (SHA-256 differs).' }
        if ([string]$built.public_key -cne $publicKey) { Stop-WithError 'The app inside trusts another public key.' }
    } else {
        # The build must not see the signing key or the password (it runs programs that come with the parts).
        $password = $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD
        Remove-Item Env:\TAURI_SIGNING_PRIVATE_KEY_PASSWORD, Env:\TAURI_SIGNING_PRIVATE_KEY, Env:\TAURI_SIGNING_PRIVATE_KEY_PATH -ErrorAction SilentlyContinue
        $overrideFile = Join-Path ([System.IO.Path]::GetTempPath()) ("xandurbolte-build-" + [Guid]::NewGuid().ToString('N') + '.json')
        $override = @{
            bundle  = @{ createUpdaterArtifacts = $false }
            plugins = @{ updater = @{ pubkey = $publicKey } }
        }
        [System.IO.File]::WriteAllText($overrideFile, ($override | ConvertTo-Json -Depth 6), [System.Text.UTF8Encoding]::new($false))
        $installer = Build-Installer
        if ($null -ne $password) { $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = $password }
        $password = $null
    }

    if (-not $BuildOnly) {
        if (-not (Invoke-Sign $installer)) { Stop-WithError "Signing failed. $($signLines | Select-Object -Last 1)" }
        if (-not (Test-Signature $installer)) { Stop-WithError 'The signature does not match. Nothing was copied.' }
    }
} finally {
    if ($ownPassword) { Remove-Item Env:\TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue }
    foreach ($path in @($overrideFile, $trialFile, "$trialFile.sig")) {
        if ($path -and $path -ne '.sig') { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
    }
}

[System.IO.Directory]::CreateDirectory($OutputDir) | Out-Null
$hash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash
if ($BuildOnly) {
    $file = Split-Path -Leaf $installer
    Copy-Item -LiteralPath $installer -Destination (Join-Path $OutputDir $file) -Force
    $receiver = Join-Path $tauriDirectory 'binaries/xandurbolte-receiver-x86_64-pc-windows-msvc.exe'
    Copy-Item -LiteralPath $receiver -Destination (Join-Path $OutputDir 'xandurbolte-receiver.exe') -Force
    $built = [ordered]@{ version = $version; file = $file; sha256 = $hash; receiver_sha256 = (Get-FileHash -LiteralPath $receiver -Algorithm SHA256).Hash; public_key = $publicKey }
    [System.IO.File]::WriteAllText((Join-Path $OutputDir 'build.json'), ($built | ConvertTo-Json), [System.Text.UTF8Encoding]::new($false))
    Write-Output "OK version=$version (not signed) sha256=$hash"
    Write-Output "OK files written to: $OutputDir"
    exit 0
}
Copy-Item -LiteralPath $installer -Destination (Join-Path $OutputDir 'Xandurbolte_x64-setup.exe') -Force
$signature = (Get-Content -LiteralPath "$installer.sig" -Raw).Trim()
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

Write-Output "OK version=$version"
Write-Output "OK installer=$([math]::Round((Get-Item -LiteralPath $installer).Length / 1MB, 2)) MB sha256=$hash"
Write-Output "OK files written to: $OutputDir"
Write-Output 'NEXT: commit public/downloads, build the web part, and publish (see RELEASING.md).'
