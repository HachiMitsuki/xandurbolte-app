# Runs inside Windows Sandbox at logon (Windows PowerShell 5.1). ASCII only.
# 1) writes what the clean PC has (claude / codex / pwsh / node / git / WebView2)
# 2) installs the desktop app from the read-only "xb-in" folder silently (current user, no admin) and opens it
# 3) opens the guide for the person
# 4) for 3 hours, every 30 seconds, copies the receiver's log and state into the writable "xb-out" folder
#    so the host can read the result after the walkthrough. No keys are copied (config/key files are skipped).
$ErrorActionPreference = 'Continue'
$desk = Join-Path $env:USERPROFILE 'Desktop'
$in = Join-Path $desk 'xb-in'
$out = Join-Path $desk 'xb-out'
$log = Join-Path $out 'inside.log'

function Write-Log([string]$Message) {
    $line = (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss') + ' ' + $Message
    Add-Content -LiteralPath $log -Value $line -Encoding UTF8
}

function Get-Where([string]$Name) {
    $found = Get-Command $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($found) { return $found.Source }
    $local = Join-Path $env:USERPROFILE ('.local\bin\' + $Name + '.exe')
    if (Test-Path -LiteralPath $local) { return $local }
    return 'none'
}

Write-Log 'start'
Write-Log ('os=' + [Environment]::OSVersion.VersionString + ' ps=' + $PSVersionTable.PSVersion.ToString())
foreach ($name in @('claude', 'codex', 'pwsh', 'node', 'git', 'winget')) { Write-Log ('cmd ' + $name + '=' + (Get-Where $name)) }
$webview = Get-ItemProperty -Path 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}' -ErrorAction SilentlyContinue
if ($webview) { Write-Log ('webview2=' + $webview.pv) } else { Write-Log 'webview2=none(registry)' }

$setup = Get-ChildItem -LiteralPath $in -Filter '*setup.exe' -File | Select-Object -First 1
if (-not $setup) { Write-Log 'RESULT=NG no-installer'; exit 1 }
$localSetup = Join-Path $env:TEMP $setup.Name
Copy-Item -LiteralPath $setup.FullName -Destination $localSetup -Force
Write-Log ('installer=' + $setup.Name + ' sha256=' + (Get-FileHash -LiteralPath $localSetup -Algorithm SHA256).Hash)
$install = Start-Process -FilePath $localSetup -ArgumentList '/S' -Wait -PassThru
Write-Log ('installer exit=' + $install.ExitCode)

$appDir = Join-Path $env:LOCALAPPDATA 'Xandurbolte'
$app = Get-ChildItem -LiteralPath $appDir -Filter '*.exe' -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -notmatch 'uninstall|receiver' } | Select-Object -First 1
if ($app) {
    Write-Log ('app=' + $app.Name)
    $bundled = Get-ChildItem -LiteralPath $appDir -Filter 'xandurbolte-receiver*.exe' -File -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($bundled) { Write-Log ('bundled receiver=' + $bundled.Name + ' sha256=' + (Get-FileHash -LiteralPath $bundled.FullName -Algorithm SHA256).Hash) } else { Write-Log 'bundled receiver=none' }
    Start-Process -FilePath $app.FullName
    # Starting is not opening: wait, then record the window title and whether WebView2 really runs.
    Start-Sleep -Seconds 20
    $running = Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($app.Name)) -ErrorAction SilentlyContinue | Select-Object -First 1
    $webviews = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" -ErrorAction SilentlyContinue).Count
    $title = ''
    if ($running) { $title = $running.MainWindowTitle }
    if ($running -and $webviews -gt 0 -and $title -ne 'Error') { Write-Log ('APP=OPEN title=' + $title + ' webview2=' + $webviews) }
    else { Write-Log ('RESULT=NG app-not-open title=' + $title + ' webview2=' + $webviews) }
} else {
    Write-Log 'RESULT=NG app-not-installed'
}

# Windows Sandbox has no Notepad (seen 2026-12-24), so Edge shows the guide (UTF-8 with BOM). Copied first: the
# mapped folder is read-only. Starting is not opening: look for the window, and say so when it is not there.
$guide = Join-Path $in 'guide.txt'
if (Test-Path -LiteralPath $guide) {
    $page = Join-Path $env:TEMP 'yuirelay-guide.txt'
    Copy-Item -LiteralPath $guide -Destination $page -Force
    try { Start-Process -FilePath msedge.exe -ArgumentList '--no-first-run', ('"' + ([Uri]$page).AbsoluteUri + '"') -ErrorAction Stop }
    catch { Write-Log ('guide: msedge did not start (' + $_.Exception.GetType().Name + ')') }
    $shown = $null
    for ($i = 0; $i -lt 10 -and -not $shown; $i++) {
        Start-Sleep -Seconds 2
        $shown = Get-Process -Name msedge -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like '*Yuirelay*' } | Select-Object -First 1
    }
    if ($shown) { Write-Log 'GUIDE=OPEN' } else { Write-Log 'GUIDE=NG not shown; open guide.txt in the kit folder on the host' }
}

$receiverDir = Join-Path $env:LOCALAPPDATA 'xandurbolte-receiver'
$stateFile = Join-Path $out 'state.txt'
$end = (Get-Date).AddHours(3)
$lastSummary = ''
while ((Get-Date) -lt $end) {
    Start-Sleep -Seconds 30
    if (Test-Path -LiteralPath $receiverDir) {
        Get-ChildItem -LiteralPath $receiverDir -Filter '*.log' -File -ErrorAction SilentlyContinue |
            ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $out ('receiver-' + $_.Name)) -Force -ErrorAction SilentlyContinue }
        $names = (Get-ChildItem -LiteralPath $receiverDir -File -ErrorAction SilentlyContinue | ForEach-Object { $_.Name }) -join ','
    } else {
        $names = '(no receiver folder)'
    }
    $task = 'none'
    $scheduled = Get-ScheduledTask -TaskName 'Xandurbolte Receiver' -ErrorAction SilentlyContinue
    if ($scheduled) {
        $info = $scheduled | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue
        $task = [string]$scheduled.State
        if ($info) { $task += ' last=' + $info.LastRunTime.ToString('s') + ' result=' + $info.LastTaskResult }
    }
    $procs = (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match 'xandurbolte|claude' } | ForEach-Object { $_.ProcessName }) -join ','
    $summary = 'claude=' + (Get-Where 'claude') + ' | receiver files=' + $names + ' | task=' + $task + ' | procs=' + $procs
    Set-Content -LiteralPath $stateFile -Value ((Get-Date -Format 'yyyy-MM-ddTHH:mm:ss') + ' ' + $summary) -Encoding UTF8
    if ($summary -ne $lastSummary) { Write-Log ('state ' + $summary); $lastSummary = $summary }
}
Write-Log 'end (3 hours)'
