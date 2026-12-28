#Requires -Version 7.0
<#
Drives the "Setup" page of the desktop app from start to finish inside Windows Sandbox (no network).
Real: the server code, the web pages, the desktop app window, the receiver, the scheduled task.
Stand-ins: claude.exe (setup/fake-claude.cs) and Windows Hello (a test key; test-only builds, never handed out).

  pwsh -File scripts/sandbox/auto-setup-check.ps1            build the test programs, then run
  pwsh -File scripts/sandbox/auto-setup-check.ps1 -SkipBuild run again with the programs built before
  pwsh -File scripts/sandbox/auto-setup-check.ps1 -PaceSeconds 5 a quick run while fixing (run once more without it at the end)
#>
param(
    [string]$KitDir = "$PSScriptRoot\..\..\.cache\sandbox-setup",
    [ValidateRange(1, 86400)][int]$TimeoutSeconds = 900,
    # Seconds between two visits of the receiver. 0 = one minute, like the program people get.
    [ValidateRange(0, 60)][int]$PaceSeconds = 0,
    [switch]$SkipBuild,
    [switch]$KeepOpen
)
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = [IO.Path]::GetFullPath("$PSScriptRoot\..\..")
$KitDir = [IO.Path]::GetFullPath($KitDir)
$target = Join-Path $KitDir 'target'
$receiver = Join-Path $target 'receiver\release\xandurbolte-receiver-rs.exe'
$desktop = Join-Path $target 'desktop\release\xandurbolte-desktop.exe'
$modules = @("$root\node_modules", "$root\..\..\node_modules") | Where-Object { Test-Path "$_\vite" } | Select-Object -First 1
if (!$modules) { Write-Output 'Run "npm install" first.'; exit 2 }
if (!(Get-Command wsb.exe -ErrorAction SilentlyContinue)) { Write-Output 'Windows Sandbox and the wsb CLI are required.'; exit 2 }
$list = wsb.exe list --raw | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $list.WindowsSandboxEnvironments) { Write-Output 'Windows Sandbox is already in use. Left it running.'; exit 3 }

$inputDir = Join-Path $KitDir 'xb-in'
$outDir = Join-Path $KitDir 'xb-out'
$stamp = Get-Date -Format yyyyMMdd-HHmmss-fff
foreach ($folder in $inputDir, $outDir) {
    if (Test-Path -LiteralPath $folder) { Move-Item -LiteralPath $folder -Destination "$folder-$stamp" }
    $null = New-Item -ItemType Directory -Path $folder -Force
}

# The parts do not depend on each other, so they are built at the same time (cargo: a third of the CPUs each).
$node = (Get-Command node.exe).Source
$jobs = @(
    @{ Name = 'web'; Folder = $root; File = $node; Arguments = @("$modules\vite\bin\vite.js", 'build', '--configLoader', 'runner', '--outDir', "$inputDir\dist", '--emptyOutDir', '--logLevel', 'warn') }
    @{ Name = 'driver'; Folder = $root; File = $node; Arguments = @("$modules\esbuild\bin\esbuild", "$PSScriptRoot\setup\drive.ts", '--bundle', '--platform=node', '--format=esm', "--outfile=$inputDir\drive.mjs", '--log-level=warning', "--banner:js=import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);") }
)
if (!$SkipBuild) {
    $cpus = [Math]::Max(1, [int][Math]::Floor([Environment]::ProcessorCount / 3))
    $cargo = (Get-Command cargo.exe).Source
    $jobs += @{ Name = 'receiver'; Folder = "$root\receiver-rs"; File = $cargo; Arguments = @('build', '--release', '--locked', '--offline', '--jobs', $cpus, '--target-dir', "$target\receiver", '--features', 'insecure-test-hello') }
    $jobs += @{ Name = 'desktop'; Folder = "$root\desktop\src-tauri"; File = $cargo; Arguments = @('build', '--release', '--locked', '--offline', '--jobs', $cpus, '--target-dir', "$target\desktop", '--features', 'tauri/custom-protocol,insecure-local-test') }
}
# A clean Windows has no VCRUNTIME140.dll. The receiver is not bundled (it is copied below).
$env:CARGO_ENCODED_RUSTFLAGS = '-Ctarget-feature=+crt-static'
$env:TAURI_CONFIG = '{"bundle":{"externalBin":[]}}'
try {
    $built = @($jobs | ForEach-Object -ThrottleLimit 4 -Parallel {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        Set-Location -LiteralPath $_.Folder
        $list = $_.Arguments
        $lines = @(& $_.File @list 2>&1 | ForEach-Object { "$_" })
        [pscustomobject]@{ Name = $_.Name; Code = $LASTEXITCODE; Seconds = [int]$timer.Elapsed.TotalSeconds; Lines = $lines }
    })
} finally { Remove-Item Env:\CARGO_ENCODED_RUSTFLAGS, Env:\TAURI_CONFIG -ErrorAction SilentlyContinue }
foreach ($part in $built) {
    Write-Output "built $($part.Name) in $($part.Seconds)s"
    if ($part.Code -ne 0) { Write-Output $part.Lines; throw "Build failed: $($part.Name)" }
}
if ($built.Count -ne $jobs.Count) { throw 'Build failed: a part did not report' }
if ($PaceSeconds) { Set-Content -LiteralPath "$inputDir\pace.txt" -Value $PaceSeconds -Encoding ascii }
Get-ChildItem "$inputDir\dist\downloads" -Filter '*.exe' -ErrorAction SilentlyContinue | Remove-Item
$null = New-Item -ItemType Directory "$inputDir\app"
Copy-Item -LiteralPath $desktop -Destination "$inputDir\app\Xandurbolte.exe"
Copy-Item -LiteralPath $receiver -Destination "$inputDir\app\xandurbolte-receiver.exe"
Copy-Item -LiteralPath $node, "$PSScriptRoot\setup\fake-claude.cs" -Destination $inputDir

$xml = @"
<Configuration>
  <Networking>Disable</Networking>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <MemoryInMB>6144</MemoryInMB>
  <MappedFolders>
    <MappedFolder><HostFolder>$([Security.SecurityElement]::Escape($inputDir))</HostFolder><SandboxFolder>C:\xb-in</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder>
    <MappedFolder><HostFolder>$([Security.SecurityElement]::Escape($outDir))</HostFolder><SandboxFolder>C:\xb-out</SandboxFolder><ReadOnly>false</ReadOnly></MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>C:\xb-in\node.exe C:\xb-in\drive.mjs</Command></LogonCommand>
</Configuration>
"@
$started = wsb.exe start --config $xml --raw | ConvertFrom-Json
if (!$started.Id) { Write-Output 'RESULT=FAIL sandbox did not start'; exit 1 }
$failed = @()
try {
    $null = Start-Process wsb.exe -ArgumentList 'connect','--id',$started.Id -PassThru
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path -LiteralPath "$outDir\result.json")) {
        if ($timer.Elapsed.TotalSeconds -ge $TimeoutSeconds) { $failed += 'timeout'; break }
        Start-Sleep -Milliseconds 500
    }
} finally {
    if ($KeepOpen) { Write-Output "Left open: wsb stop --id $($started.Id)" } else { $null = wsb.exe stop --id $started.Id }
}
if (Test-Path -LiteralPath "$outDir\result.json") {
    $rows = @(Get-Content -LiteralPath "$outDir\result.json" -Raw | ConvertFrom-Json)
    foreach ($row in $rows) {
        Write-Output "$($row.ok ? 'OK' : 'NG')  $($row.name)  $($row.detail)"
        if (!$row.ok) { $failed += $row.name }
    }
}
Write-Output "Photos and log: $outDir"
if ($failed.Count) { Write-Output "RESULT=FAIL failed=$($failed -join ',')"; exit 1 }
Write-Output "RESULT=PASS checks=$($rows.Count)"
exit 0
