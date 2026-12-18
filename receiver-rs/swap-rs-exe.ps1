# Swap the Rust receiver exe of the "Xandurbolte Receiver" task to a new build WITHOUT stopping the task
# (Windows PowerShell 5.1; ASCII only on purpose). Written 2026-12-17 for xandurbolte stage 2 and later.
#
# Why not Stop-ScheduledTask: stopping the task ends every process in its job, including the hidden
# consoles that run request conversations (seen on 2026-12-17 14:15). The home PC swap showed that
# killing only the receiver main process (xandurbolte-receiver-rs.exe WITHOUT --remote-job) leaves the
# hidden consoles running; the new main reads desktop-runs.json / remote-kept.json and keeps watching.
# This script is started through WMI so that it is not a child of the receiver (it must survive the kill).
#
# 1. Checks: the new exe exists and its SHA-256 is -Sha256; the task runs conhost --headless <Exe>.
# 2. Backup: task.xml, config.json, desktop-runs.json, remote-kept.json and a copy of the current exe go
#    to backup-before-<Label>-<stamp>. Nothing is deleted anywhere.
# 3. Waits until desktop-runs.json holds no request other than -KeepId (requests whose conversation is
#    allowed to keep running through the swap) and the last receiver.log line is a fresh "No request."
# 4. Kills the receiver main process only, renames the current exe to <exe>.old-<Label>-<stamp> (a running
#    image may be renamed; hidden consoles keep running from the renamed file), copies the new exe in,
#    checks its hash, and starts the task.
# 5. Pass = a new main process runs the new exe and receiver.log gets two polls ("No request." or
#    "Request started.") after the swap with no "Cycle failed." / "Claim rejected." / "Receiver stopped".
# 6. On fail: kills the new main only, puts the old exe back and starts the task again.
# -AfterLabel <label> (2026-12-17): before step 2, waits until the swap waiter <label> has ended (its log has a
# final line, or its process is gone), so two waiters never swap at the same time. The backup is then taken
# from the exe that waiter left in place.
# -AfterFinish (2026-12-18): in step 3 a fresh "Finish sent." last line also counts as idle (with no other
# request running, as always). For a PC with requests queued for it: when a request ends, the receiver sends
# its result from the 1-second loop of wait() and then idles in that loop until 60 s after the last log line
# before it claims the next one, so a "No request." line never comes while the queue lasts. That 60 s idle is
# the same state as after "No request." (receiver.rs: wait()).
param(
    [Parameter(Mandatory = $true)][string]$NewExe,
    [Parameter(Mandatory = $true)][string]$Sha256,
    [Parameter(Mandatory = $true)][string]$Label,
    [string[]]$KeepId = @(),
    [int]$MaxMinutes = 240,
    [string]$AfterLabel = '',
    [switch]$AfterFinish,
    [switch]$DryRun
)
$ErrorActionPreference = 'Continue'
$taskName = 'Xandurbolte Receiver'
$dir = Join-Path $env:LOCALAPPDATA 'xandurbolte-receiver'
$exe = Join-Path $dir 'xandurbolte-receiver-rs.exe'
$log = Join-Path $dir ('swap-' + $Label + '.log')
$runsFile = Join-Path $dir 'desktop-runs.json'
$recvLog = Join-Path $dir 'receiver.log'
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'

function Write-SwapLog([string]$Message) {
    Add-Content -LiteralPath $log -Value ((Get-Date).ToString('yyyy-MM-ddTHH:mm:ss') + ' ' + $Message) -Encoding UTF8
}
function Get-LineTime([string]$Line) {
    $ts = ($Line -split ' ', 2)[0]
    try {
        return [DateTime]::Parse($ts, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
    } catch { return $null }
}
function Get-Main {
    @(Get-CimInstance Win32_Process -Filter "Name='xandurbolte-receiver-rs.exe'" | Where-Object {
        $_.CommandLine -notlike '*--remote-job*' -and $_.CommandLine -notlike '*--check*' -and $_.CommandLine -notlike '*--config-dir*'
    })
}
function Get-Hash([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Get-OtherRuns {
    try { $raw = [string](Get-Content -LiteralPath $runsFile -Raw) } catch { return @('?') }
    if (-not $raw.Trim()) { return @() }
    try { $parsed = ConvertFrom-Json -InputObject $raw } catch { return @('?') }
    $others = @()
    foreach ($r in @($parsed)) { if ($r -and ($KeepId -notcontains [string]$r.id)) { $others += [string]$r.id } }
    return ,$others
}
function Wait-Polls([DateTime]$Since, [int]$Seconds) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Seconds 10
        $after = @(Get-Content -LiteralPath $recvLog -Tail 40 | Where-Object { (Get-LineTime $_) -gt $Since })
        $bad = @($after | Where-Object { $_ -like '*Cycle failed.' -or $_ -like '*Claim rejected.' -or $_ -like '*Receiver stopped*' })
        if ($bad.Count -gt 0) { return 'receiver.log: ' + (($bad[0] -split ' ', 2)[1]) }
        $polls = @($after | Where-Object { $_ -like '*No request.' -or $_ -like '*Request started.' })
        $main = @(Get-Main)
        if ($main.Count -lt 1 -and ([DateTime]::UtcNow - $Since).TotalSeconds -gt 45) { return 'no receiver main process' }
        if ($main.Count -ge 1 -and $polls.Count -ge 2) {
            Write-SwapLog ('verify: main=' + ($main | ForEach-Object { $_.ProcessId }) + ' polls=' + $polls.Count + ' task=' + (Get-ScheduledTask -TaskName $taskName).State)
            return 'OK'
        }
    }
    return 'timeout'
}
function Start-Task {
    for ($i = 0; $i -lt 12; $i++) {
        $state = (Get-ScheduledTask -TaskName $taskName).State
        if ($state -ne 'Running') { break }
        Start-Sleep -Seconds 5
    }
    Write-SwapLog ('task state before start: ' + (Get-ScheduledTask -TaskName $taskName).State)
    Start-ScheduledTask -TaskName $taskName
}
function Stop-Main {
    $hosts = @()
    foreach ($p in @(Get-Main)) {
        $parent = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $p.ParentProcessId) -ErrorAction SilentlyContinue
        if ($parent -and $parent.Name -eq 'conhost.exe' -and $parent.CommandLine -like '*--headless*') { $hosts += $parent.ProcessId }
        Write-SwapLog ('stopping receiver main pid=' + $p.ProcessId + ' host=' + ($hosts -join ','))
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    $gone = $false
    for ($i = 0; $i -lt 12; $i++) { if (@(Get-Main).Count -eq 0) { $gone = $true; break }; Start-Sleep -Seconds 5 }
    # The task's headless console normally ends with its only client. If it is still there after 30 s, end
    # just that console (never Stop-ScheduledTask, which would end the hidden consoles too).
    if ($gone) {
        Start-Sleep -Seconds 30
        foreach ($h in $hosts) {
            if (Get-Process -Id $h -ErrorAction SilentlyContinue) { Write-SwapLog ('ending leftover headless console pid=' + $h); Stop-Process -Id $h -Force -ErrorAction SilentlyContinue }
        }
    }
    return $gone
}

Write-SwapLog ('swap waiter started pid=' + $PID + ' label=' + $Label + ' keep=' + ($KeepId -join ',') + ' afterFinish=' + [bool]$AfterFinish)
if (-not (Test-Path -LiteralPath $NewExe)) { Write-SwapLog 'ABORT: new exe not found; nothing changed'; exit 1 }
if ((Get-Hash $NewExe) -ne $Sha256.ToLowerInvariant()) { Write-SwapLog 'ABORT: new exe hash differs; nothing changed'; exit 1 }
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if (-not $task) { Write-SwapLog 'ABORT: task not found; nothing changed'; exit 1 }
if ($task.Actions[0].Arguments -notlike ('*' + $exe + '*')) { Write-SwapLog 'ABORT: task does not run the Rust exe; nothing changed'; exit 1 }

# 1b. wait for an earlier swap waiter to end. "RESULT=NG ...; rolling back" is not final (ROLLBACK follows).
if ($AfterLabel) {
    if ($AfterLabel -eq $Label) { Write-SwapLog 'ABORT: -AfterLabel is this label; nothing changed'; exit 1 }
    $afterLog = Join-Path $dir ('swap-' + $AfterLabel + '.log')
    $final = 'RESULT=OK|RESULT=NG old exe kept|ROLLBACK|ABORT|DRYRUN'
    $afterDeadline = (Get-Date).AddMinutes($MaxMinutes)
    $ended = ''
    Write-SwapLog ('waiting for swap ' + $AfterLabel + ' to end')
    while ((Get-Date) -lt $afterDeadline) {
        $lines = @(); if (Test-Path -LiteralPath $afterLog) { $lines = @(Get-Content -LiteralPath $afterLog) }
        $done = @($lines | Where-Object { $_ -match $final })
        if ($done.Count -gt 0) { $ended = 'final line: ' + (($done[-1] -split ' ', 2)[1]); break }
        $start = @($lines | Where-Object { $_ -match 'swap waiter started pid=(\d+)' })
        if ($start.Count -eq 0) { $ended = 'no waiter started'; break }
        $null = $start[-1] -match 'swap waiter started pid=(\d+)'
        $other = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $Matches[1]) -ErrorAction SilentlyContinue
        $pidText = $Matches[1]
        if (-not $other -or [string]$other.CommandLine -notmatch ('-Label\s+"?' + [regex]::Escape($AfterLabel) + '"?(\s|$)')) { $ended = 'waiter pid ' + $pidText + ' is gone'; break }
        Start-Sleep -Seconds 10
    }
    if (-not $ended) { Write-SwapLog ('ABORT: swap ' + $AfterLabel + ' did not end within ' + $MaxMinutes + ' min; nothing changed'); exit 1 }
    Write-SwapLog ('swap ' + $AfterLabel + ' ended (' + $ended + ')')
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if (-not $task -or $task.Actions[0].Arguments -notlike ('*' + $exe + '*')) { Write-SwapLog 'ABORT: task changed while waiting; nothing changed'; exit 1 }
}
if ((Get-Hash $exe) -eq $Sha256.ToLowerInvariant()) { Write-SwapLog 'ABORT: the new exe is already in place; nothing changed'; exit 0 }

# 2. backup
$backup = Join-Path $dir ('backup-before-' + $Label + '-' + $stamp)
New-Item -ItemType Directory -Path $backup -Force | Out-Null
Export-ScheduledTask -TaskName $taskName | Set-Content -LiteralPath (Join-Path $backup 'task.xml') -Encoding UTF8
foreach ($name in 'config.json', 'desktop-runs.json', 'remote-kept.json', 'xandurbolte-receiver-rs.exe') {
    $source = Join-Path $dir $name
    if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination $backup }
}
Write-SwapLog ('backup: ' + $backup + ' old exe sha256=' + (Get-Hash $exe))

# 3. wait
$deadline = (Get-Date).AddMinutes($MaxMinutes)
$ready = $false
$lastNote = ''
while ((Get-Date) -lt $deadline) {
    $others = Get-OtherRuns
    $last = [string](Get-Content -LiteralPath $recvLog -Tail 1)
    $t = Get-LineTime $last
    $age = if ($t) { ([DateTime]::UtcNow - $t).TotalSeconds } else { 9999 }
    $note = 'other runs=' + $others.Count + ' last=' + (($last -split ' ', 2)[1])
    if ($note -ne $lastNote) { Write-SwapLog ('waiting: ' + $note); $lastNote = $note }
    $idle = ($last -like '*No request.') -or ($AfterFinish -and $last -like '*Finish sent.')
    if ($others.Count -eq 0 -and $idle -and $age -lt 20) { $ready = $true; break }
    Start-Sleep -Seconds 3
}
if (-not $ready) { Write-SwapLog ('ABORT: other requests still running after ' + $MaxMinutes + ' min; nothing changed'); exit 1 }
if ($DryRun) {
    $main = @(Get-Main)
    Write-SwapLog ('DRYRUN ready: main=' + (($main | ForEach-Object { [string]$_.ProcessId + '/parent ' + [string]$_.ParentProcessId }) -join ',') + ' task=' + (Get-ScheduledTask -TaskName $taskName).State + '; nothing changed')
    exit 0
}

# 4. swap
if (-not (Stop-Main)) { Write-SwapLog 'ABORT: receiver main did not stop; starting the task again'; Start-Task; exit 1 }
$old = $exe + '.old-' + $Label + '-' + $stamp
try {
    Rename-Item -LiteralPath $exe -NewName (Split-Path $old -Leaf) -ErrorAction Stop
    Copy-Item -LiteralPath $NewExe -Destination $exe -ErrorAction Stop
} catch {
    Write-SwapLog ('swap failed: ' + $_.Exception.GetType().Name)
    if (-not (Test-Path -LiteralPath $exe) -and (Test-Path -LiteralPath $old)) { Rename-Item -LiteralPath $old -NewName (Split-Path $exe -Leaf) }
    Start-Task
    Write-SwapLog 'RESULT=NG old exe kept and task started again'
    exit 1
}
if ((Get-Hash $exe) -ne $Sha256.ToLowerInvariant()) { Write-SwapLog 'hash after copy differs' }
$swapAt = [DateTime]::UtcNow
Start-Task
Write-SwapLog ('new exe in place (old kept as ' + (Split-Path $old -Leaf) + '); task started')

# 5. verify
$why = Wait-Polls $swapAt 210
if ($why -eq 'OK' -and (Get-Hash $exe) -eq $Sha256.ToLowerInvariant()) {
    Write-SwapLog 'RESULT=OK new receiver is polling'
    exit 0
}

# 6. rollback
Write-SwapLog ('RESULT=NG ' + $why + '; rolling back')
Stop-Main | Out-Null
$failed = $exe + '.failed-' + $Label + '-' + $stamp
Rename-Item -LiteralPath $exe -NewName (Split-Path $failed -Leaf) -ErrorAction SilentlyContinue
Rename-Item -LiteralPath $old -NewName (Split-Path $exe -Leaf) -ErrorAction SilentlyContinue
$backAt = [DateTime]::UtcNow
Start-Task
$back = Wait-Polls $backAt 210
Write-SwapLog ('ROLLBACK ' + $back)
exit 1
