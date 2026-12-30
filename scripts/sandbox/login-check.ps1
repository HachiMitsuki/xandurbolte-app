#Requires -Version 7.0
<#
Walks the finished installer through "Setup" on a clean Windows (Windows Sandbox, with internet), with the real Claude Code.
The script presses every button. The person does one thing: log in to Claude in the sandbox when the page opens.
Nothing on this PC changes, no Yuirelay account is made, and the sandbox is closed at the end.

  pwsh -File scripts/sandbox/login-check.ps1 -Installer <..._x64-setup.exe>             the real walk
  pwsh -File scripts/sandbox/login-check.ps1 -Installer <..._x64-setup.exe> -Pretend    try only this script (a stand-in Claude, no person)
  -PrepareOnly   build the web pages and the driver into -KitDir and stop
  -Prepared      use what -PrepareOnly made (needs no repository tools)

Progress: xb-out\stage.txt (prepare, claude, login = the person's turn, wait, end). Result: xb-out\result.json and photos.
#>
param(
    [string]$Installer = '',
    [string]$KitDir = "$PSScriptRoot\..\..\.cache\sandbox-login",
    [ValidateRange(1, 86400)][int]$TimeoutSeconds = 3600,
    [switch]$Pretend,
    [switch]$PrepareOnly,
    [switch]$Prepared,
    [switch]$KeepOpen
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = [IO.Path]::GetFullPath("$PSScriptRoot\..\..")
$KitDir = [IO.Path]::GetFullPath($KitDir)
$inputDir = Join-Path $KitDir 'xb-in'
$outDir = Join-Path $KitDir 'xb-out'
$stamp = Get-Date -Format yyyyMMdd-HHmmss-fff

if (!$Prepared) {
    if (!(Test-Path -LiteralPath $Installer -PathType Leaf) -or $Installer -notlike '*_x64-setup.exe') { Write-Output 'Give -Installer <..._x64-setup.exe>.'; exit 2 }
    $modules = @("$root\node_modules", "$root\..\..\node_modules") | Where-Object { Test-Path "$_\vite" } | Select-Object -First 1
    if (!$modules) { Write-Output 'Run "npm install" first.'; exit 2 }
    if (Test-Path -LiteralPath $inputDir) { Move-Item -LiteralPath $inputDir -Destination "$inputDir-$stamp" }
    $null = New-Item -ItemType Directory -Path $inputDir -Force
    $node = (Get-Command node.exe).Source
    Push-Location -LiteralPath $root
    try {
        & $node "$modules\vite\bin\vite.js" build --configLoader runner --outDir "$inputDir\dist" --emptyOutDir --logLevel warn
        if ($LASTEXITCODE) { throw 'Build failed: web' }
        & $node "$modules\esbuild\bin\esbuild" "$PSScriptRoot\setup\login.ts" --bundle --platform=node --format=esm "--outfile=$inputDir\login.mjs" --log-level=warning "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
        if ($LASTEXITCODE) { throw 'Build failed: driver' }
    } finally { Pop-Location }
    Get-ChildItem "$inputDir\dist\downloads" -Filter '*.exe' -ErrorAction SilentlyContinue | Remove-Item
    Copy-Item -LiteralPath $node, $Installer -Destination $inputDir
    if ($Pretend) { Copy-Item -LiteralPath "$PSScriptRoot\setup\fake-claude.cs" -Destination $inputDir }
    if ($PrepareOnly) { Write-Output "OK prepared: $inputDir"; exit 0 }
}

if (!(Get-Command wsb.exe -ErrorAction SilentlyContinue)) { Write-Output 'Windows Sandbox and the wsb CLI are required.'; exit 2 }
$list = wsb.exe list --raw | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $list.WindowsSandboxEnvironments) { Write-Output 'Windows Sandbox is already in use. Left it running.'; exit 3 }
if (Test-Path -LiteralPath $outDir) { Move-Item -LiteralPath $outDir -Destination "$outDir-$stamp" }
$null = New-Item -ItemType Directory -Path $outDir -Force

$xml = @"
<Configuration>
  <Networking>Enable</Networking>
  <ClipboardRedirection>Enable</ClipboardRedirection>
  <MemoryInMB>6144</MemoryInMB>
  <MappedFolders>
    <MappedFolder><HostFolder>$([Security.SecurityElement]::Escape($inputDir))</HostFolder><SandboxFolder>C:\xb-in</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$([Security.SecurityElement]::Escape($outDir))</HostFolder><SandboxFolder>C:\xb-out</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>C:\xb-in\node.exe C:\xb-in\login.mjs</Command></LogonCommand>
</Configuration>
"@
$started = wsb.exe start --config $xml --raw | ConvertFrom-Json
if (!$started.Id) { Write-Output 'RESULT=FAIL sandbox did not start'; exit 1 }
$failed = @()
$rows = @()
$last = ''
$look = 10
try {
    $null = Start-Process wsb.exe -ArgumentList 'connect','--id',$started.Id -PassThru
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path -LiteralPath "$outDir\result.json")) {
        $stage = [string](Get-Content -LiteralPath "$outDir\stage.txt" -ErrorAction SilentlyContinue)
        if ($stage -and $stage -ne $last) { Write-Output "STAGE $stage $([int]$timer.Elapsed.TotalSeconds)s"; $last = $stage }
        if ($timer.Elapsed.TotalSeconds -ge $TimeoutSeconds) { $failed += 'timeout'; break }
        if ($timer.Elapsed.TotalSeconds -ge $look) {
            $look = $timer.Elapsed.TotalSeconds + 10
            if ("$(wsb.exe list --raw)" -notlike "*$($started.Id)*") { $failed += 'the sandbox was closed'; break }
        }
        Start-Sleep -Milliseconds 500
    }
} finally {
    if ($KeepOpen) { Write-Output "Left open: wsb stop --id $($started.Id)" } else { $null = wsb.exe stop --id $started.Id 2>&1 }
}
$file = @("$outDir\result.json", "$outDir\progress.json") | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if ($file) {
    $rows = @(Get-Content -LiteralPath $file -Raw | ConvertFrom-Json)
    foreach ($row in $rows) {
        Write-Output "$($row.ok ? 'OK' : 'NG')  $($row.name)  $($row.detail)"
        if (!$row.ok) { $failed += $row.name }
    }
}
Write-Output "Photos and log: $outDir"
if ($failed.Count -or !$rows.Count) { Write-Output "RESULT=FAIL failed=$($failed -join ',')"; exit 1 }
Write-Output "RESULT=PASS checks=$($rows.Count)"
exit 0
