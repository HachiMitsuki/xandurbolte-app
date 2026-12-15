#Requires -Version 7.0
<#
Creates the signing key for the desktop app's auto-update (one time only).

- You type the password yourself when the Tauri tool asks for it. This script never sees it.
- The key files are created in $HOME\.xandurbolte-signing\ (updater.key = secret, updater.key.pub = public).
- If the secret key is lost, people who already installed the app cannot get updates (they must reinstall).
  If it leaks, someone could send fake updates. Make a copy somewhere safe and keep the password elsewhere.

Run in PowerShell 7 (pwsh) from anywhere:
  pwsh -File <this folder>\new-updater-key.ps1
#>
param(
    [string]$KeyPath = (Join-Path $HOME '.xandurbolte-signing/updater.key')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$desktopDirectory = Split-Path -Parent $PSScriptRoot
$tauriCommand = Join-Path $desktopDirectory 'node_modules/.bin/tauri.cmd'
$publicPath = "$KeyPath.pub"

if ((Test-Path -LiteralPath $KeyPath) -or (Test-Path -LiteralPath $publicPath)) {
    Write-Output "ERROR: A key already exists at $KeyPath . Nothing was changed."
    exit 1
}
if (-not (Test-Path -LiteralPath $tauriCommand)) {
    Write-Output 'ERROR: Tauri CLI is not installed. Run "npm install" in the desktop folder first.'
    exit 1
}

[System.IO.Directory]::CreateDirectory((Split-Path -Parent $KeyPath)) | Out-Null

Write-Output 'The Tauri tool will now ask you for a password. Choose it yourself and keep it somewhere safe.'
& $tauriCommand signer generate --write-keys $KeyPath
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $KeyPath) -or -not (Test-Path -LiteralPath $publicPath)) {
    Write-Output 'ERROR: The key was not created.'
    exit 1
}

Write-Output ''
Write-Output "Created secret key: $KeyPath"
Write-Output "Created public key: $publicPath"
Write-Output 'NEXT: copy the secret key file to another safe place (not this PC only). Keep the password in a different place.'
