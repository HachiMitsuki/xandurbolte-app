#Requires -Version 7.0
<#
Makes the folder used to walk through the first-time setup on a clean Windows (Windows Sandbox).
  <KitDir>\xb-in\        read-only inside the sandbox: the desktop installer, inside.ps1, guide.txt
  <KitDir>\xb-out\       writable inside the sandbox: inside.log, state.txt, receiver-*.log (read them on the host)
  <KitDir>\guide.txt    the same steps, to keep open on the host beside the sandbox
  <KitDir>\xandurbolte-test.wsb            double-click (or Start-Process) to open the sandbox
  <KitDir>\enable-windows-sandbox.cmd      turns Windows Sandbox on (admin prompt once, restart by hand)

Usage:
  pwsh -File scripts/sandbox/new-sandbox-kit.ps1 -Installer <path to Xandurbolte_*_x64-setup.exe> [-KitDir <folder>]
The default KitDir is <repository>/.cache/sandbox-kit (ignored by git). An existing xb-out is moved aside, not deleted.
#>
param(
    [Parameter(Mandatory = $true)][string]$Installer,
    [string]$KitDir = '',
    [int]$MemoryInMB = 6144
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$here = $PSScriptRoot
$repositoryRoot = Split-Path -Parent (Split-Path -Parent $here)
if (-not $KitDir) { $KitDir = Join-Path $repositoryRoot '.cache/sandbox-kit' }
if (-not (Test-Path -LiteralPath $Installer -PathType Leaf)) { throw "Installer not found: $Installer" }

$KitDir = [IO.Path]::GetFullPath($KitDir)
$inDir = Join-Path $KitDir 'xb-in'
$outDir = Join-Path $KitDir 'xb-out'
New-Item -ItemType Directory -Force -Path $inDir | Out-Null
if (Test-Path -LiteralPath $outDir) {
    $old = Join-Path $KitDir ('xb-out-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
    Move-Item -LiteralPath $outDir -Destination $old
    Write-Output "Moved the previous results to $old"
}
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

Get-ChildItem -LiteralPath $inDir -Filter '*setup.exe' -File | ForEach-Object { Move-Item -LiteralPath $_.FullName -Destination ($_.FullName + '.old-' + (Get-Date -Format 'yyyyMMddHHmmss')) }
Copy-Item -LiteralPath $Installer -Destination (Join-Path $inDir (Split-Path -Leaf $Installer)) -Force
Copy-Item -LiteralPath (Join-Path $here 'inside.ps1') -Destination (Join-Path $inDir 'inside.ps1') -Force
foreach ($to in $inDir, $KitDir) { Copy-Item -LiteralPath (Join-Path $here 'guide.txt') -Destination (Join-Path $to 'guide.txt') -Force }
Copy-Item -LiteralPath (Join-Path $here 'enable-windows-sandbox.cmd') -Destination (Join-Path $KitDir 'enable-windows-sandbox.cmd') -Force

$esc = { param([string]$s) [Security.SecurityElement]::Escape($s) }
$sandboxDesktop = 'C:\Users\WDAGUtilityAccount\Desktop'
$wsb = @"
<Configuration>
  <VGpu>Default</VGpu>
  <Networking>Default</Networking>
  <ClipboardRedirection>Enable</ClipboardRedirection>
  <MemoryInMB>$MemoryInMB</MemoryInMB>
  <MappedFolders>
    <MappedFolder>
      <HostFolder>$(& $esc $inDir)</HostFolder>
      <SandboxFolder>$sandboxDesktop\xb-in</SandboxFolder>
      <ReadOnly>true</ReadOnly>
    </MappedFolder>
    <MappedFolder>
      <HostFolder>$(& $esc $outDir)</HostFolder>
      <SandboxFolder>$sandboxDesktop\xb-out</SandboxFolder>
      <ReadOnly>false</ReadOnly>
    </MappedFolder>
  </MappedFolders>
  <LogonCommand>
    <Command>powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Minimized -File $sandboxDesktop\xb-in\inside.ps1</Command>
  </LogonCommand>
</Configuration>
"@
$wsbPath = Join-Path $KitDir 'xandurbolte-test.wsb'
[IO.File]::WriteAllText($wsbPath, $wsb, [Text.UTF8Encoding]::new($false))
[xml]$null = Get-Content -LiteralPath $wsbPath -Raw   # must be valid XML

$hash = (Get-FileHash -LiteralPath $Installer -Algorithm SHA256).Hash
Write-Output "OK kit=$KitDir"
Write-Output "OK installer=$(Split-Path -Leaf $Installer) sha256=$hash"
Write-Output "OK open: $wsbPath"
Write-Output "OK guide: $(Join-Path $KitDir 'guide.txt')"
