#Requires -Version 7.0
param(
    [string]$DownloadsDir = "$PSScriptRoot\..\..\public\downloads",
    [string]$KitDir = "$PSScriptRoot\..\..\.cache\sandbox-auto",
    [ValidateRange(1, 86400)][int]$TimeoutSeconds = 420,
    [switch]$KeepOpen
)
$ErrorActionPreference = 'Stop'
if (!(Get-Command wsb.exe -ErrorAction SilentlyContinue) -or
    !(Test-Path 'C:\Windows\System32\WindowsSandbox.exe')) {
    Write-Output 'Run scripts\sandbox\enable-windows-sandbox.cmd yourself, then restart Windows when idle.'
    Write-Output 'Windows Sandbox and the wsb CLI are required.'
    exit 2
}

$checks = @()
$sandboxId = $null
$stage = 'sandbox-list'
try {
    $list = wsb.exe list --raw | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or !$list.PSObject.Properties['WindowsSandboxEnvironments']) {
        throw 'Cannot list sandboxes'
    }
    if ($list.WindowsSandboxEnvironments) {
        Write-Output 'Windows Sandbox is already in use. Left it running.'
        exit 3
    }
    $stage = 'downloads'
    $KitDir = [IO.Path]::GetFullPath($KitDir)
    $inputDir = Join-Path $KitDir 'xb-in'
    $outDir = Join-Path $KitDir 'xb-out'
    $stamp = Get-Date -Format yyyyMMdd-HHmmss-fff
    foreach ($folder in $inputDir, $outDir) {
        if (Test-Path -LiteralPath $folder) {
            Move-Item -LiteralPath $folder -Destination "$folder-$stamp"
        }
        $null = New-Item -ItemType Directory -Path $folder -Force
    }
    Write-Output "Results: $outDir\result.json  Photo: $outDir\desktop.png"
    foreach ($file in 'latest.json','receiver.json','Xandurbolte_x64-setup.exe','xandurbolte-receiver-x64.exe') {
        Copy-Item -LiteralPath (Join-Path $DownloadsDir $file) -Destination $inputDir
    }
    Copy-Item -LiteralPath "$PSScriptRoot\auto-inside.ps1" -Destination $inputDir
    $desktop = Get-Content -LiteralPath "$inputDir\latest.json" -Raw | ConvertFrom-Json
    $receiver = Get-Content -LiteralPath "$inputDir\receiver.json" -Raw | ConvertFrom-Json
    $win = $receiver.files.'windows-x64'
    $installer = Get-Item -LiteralPath "$inputDir\Xandurbolte_x64-setup.exe"
    if ($desktop.platforms.'windows-x86_64'.url -ne $installer.Name -or
        $desktop.version -notmatch '^\d+\.\d+\.\d+$' -or
        $installer.VersionInfo.ProductVersion -ne $desktop.version -or
        $receiver.version -notmatch '^\d+\.\d+\.\d+$' -or $win.file -ne 'xandurbolte-receiver-x64.exe') {
        throw 'Invalid version or filename'
    }
    $stage = 'receiver-sha256'
    $hash = [Security.Cryptography.SHA256]::Create()
    $stream = [IO.File]::OpenRead("$inputDir\$($win.file)")
    try {
        $digest = [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '')
    } finally {
        $stream.Dispose()
        $hash.Dispose()
    }
    if ($win.sha256 -notmatch '^[a-fA-F0-9]{64}$' -or $digest -ne $win.sha256) {
        throw 'SHA256 mismatch'
    }
    $checks += @{name='downloads'; ok=$true; detail="desktop=$($desktop.version) receiver=$($receiver.version) SHA256 matched"}
    $stage = 'sandbox-start'
    $xml = @"
<Configuration>
  <Networking>Disable</Networking>
  <ClipboardRedirection>Disable</ClipboardRedirection>
  <MemoryInMB>6144</MemoryInMB>
  <MappedFolders>
    <MappedFolder>
      <HostFolder>$([Security.SecurityElement]::Escape($inputDir))</HostFolder>
      <SandboxFolder>C:\xb-in</SandboxFolder><ReadOnly>true</ReadOnly>
    </MappedFolder>
    <MappedFolder>
      <HostFolder>$([Security.SecurityElement]::Escape($outDir))</HostFolder>
      <SandboxFolder>C:\xb-out</SandboxFolder><ReadOnly>false</ReadOnly>
    </MappedFolder>
  </MappedFolders>
  <LogonCommand><Command>powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File C:\xb-in\auto-inside.ps1</Command></LogonCommand>
</Configuration>
"@
    $started = wsb.exe start --config $xml --raw | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or !$started.Id) { throw 'No sandbox ID' }
    $sandboxId = $started.Id
    $stage = 'sandbox-connect'
    $null = Start-Process wsb.exe -ArgumentList 'connect','--id',$sandboxId -PassThru
    $stage = 'timeout'
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path -LiteralPath "$outDir\result.json")) {
        if ($timer.Elapsed.TotalSeconds -ge $TimeoutSeconds) { throw 'Timed out' }
        Start-Sleep -Milliseconds 500
    }
    $stage = 'result'
    $report = Get-Content -LiteralPath "$outDir\result.json" -Raw | ConvertFrom-Json
    $expected = 'clean desktop-install desktop-open receiver-no-ai receiver-not-logged-in receiver-setup receiver-round-trip receiver-uninstall bundled-receiver desktop-uninstall'
    if (($report.checks.name -join ' ') -cne $expected) { throw 'Incomplete result' }
    foreach ($row in $report.checks) {
        if ($row.ok -isnot [bool]) { throw 'Invalid result' }
        $checks += $row
    }
} catch {
    $checks += @{name=$stage; ok=$false; detail=$_.Exception.Message}
} finally {
    if ($sandboxId -and !$KeepOpen) {
        try {
            $null = wsb.exe stop --id $sandboxId
            if ($LASTEXITCODE -ne 0) { throw 'Stop failed' }
        } catch {
            $checks += @{name='sandbox-stop'; ok=$false; detail="Check sandbox $sandboxId"}
        }
    } elseif ($sandboxId) {
        Write-Output "Left open: wsb stop --id $sandboxId"
    }
}
foreach ($row in $checks) {
    $state = if ($row.ok) { 'OK' } else { 'NG' }
    $detail = $row.detail -replace 'xb[cmk]_\S+', '[hidden]' -replace '[\r\n]+',' '
    Write-Output "$state  $($row.name)  $detail"
}
$failed = @($checks | Where-Object { !$_.ok })
if ($failed.Count) {
    Write-Output "RESULT=FAIL failed=$($failed.name -join ',')"
    exit 1
}
Write-Output "RESULT=PASS checks=$($checks.Count)"
exit 0
