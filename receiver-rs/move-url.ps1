# Point the receiver of this Windows PC at the new server address (Windows PowerShell 5.1 or 7; ASCII only on purpose).
# Written 2026-12-22 for the move to https://yuirelay.pages.dev (the old addresses serve the same data).
#
# Run it by hand on the PC (steps in Japanese: receiver-rs/README.md, "move the address"):
#   powershell -NoProfile -ExecutionPolicy Bypass -File move-url.ps1
#
# The machine key stays the same; only "url" in config.json changes. The receiver reads config.json only when it
# starts, so its main process is stopped and the task is started again. Like swap-rs-exe.ps1 it never uses
# Stop-ScheduledTask: that would end the hidden consoles of running requests too.
#
# 1. Checks: the task runs a Rust receiver exe; config.json holds one of the known old addresses; the new server
#    answers /api/auth/me with 401 (= a Yuirelay server that is up).
# 2. Backup: config.json is copied to config.json.before-<Label>-<stamp>. Nothing is deleted.
# 3. Waits until no other request is running (-KeepId: requests that may keep running) and the receiver is idle.
# 4. Stops the receiver main process only, writes the new address, starts the task.
# 5. Pass = two polls ("No request." or "Request started.") against the new address and no failure line.
# 6. On fail: puts the old config.json back and starts the task again.
# 7. -WithClaude: also changes the "xandurbolte" connection address in ~/.claude.json (the key stays the same).
#    It is off by default because that file belongs to Claude Code; the person at the PC decides.
param(
    [string]$NewUrl = 'https://yuirelay.pages.dev',
    [string]$Label = 'moveurl',
    [string[]]$KeepId = @(),
    [int]$MaxMinutes = 240,
    [switch]$WithClaude,
    [switch]$DryRun
)
$ErrorActionPreference = 'Continue'
$oldUrls = @('https://xandurbolte.pages.dev', 'https://xandurbolte-app.pages.dev')
$taskName = 'Xandurbolte Receiver'
$dir = Join-Path $env:LOCALAPPDATA 'xandurbolte-receiver'
$configPath = Join-Path $dir 'config.json'
$runsFile = Join-Path $dir 'desktop-runs.json'
$recvLog = Join-Path $dir 'receiver.log'
$log = Join-Path $dir ('move-' + $Label + '.log')
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$utf8 = New-Object System.Text.UTF8Encoding($false)

function Write-MoveLog([string]$Message) {
    $line = (Get-Date).ToString('yyyy-MM-ddTHH:mm:ss') + ' ' + $Message
    Add-Content -LiteralPath $log -Value $line -Encoding UTF8
    Write-Host $line
}
function Get-LineTime([string]$Line) {
    try {
        return [DateTime]::Parse(($Line -split ' ', 2)[0], [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime()
    } catch { return $null }
}
# Replaces the value "url" of a JSON text when it is exactly one of the old addresses. $null = nothing to replace.
function Get-MovedText([string]$Text, [string[]]$Old, [string]$New, [string]$Suffix) {
    $count = 0
    foreach ($o in $Old) {
        $rx = '("url"\s*:\s*")' + [regex]::Escape($o + $Suffix) + '(/?")'
        $count += [regex]::Matches($Text, $rx).Count
        $Text = [regex]::Replace($Text, $rx, { param($m) $m.Groups[1].Value + $New + $Suffix + '"' })
    }
    if ($count -eq 0) { return $null }
    return $Text
}
function Get-OtherRuns {
    if (-not (Test-Path -LiteralPath $runsFile)) { return @() }
    try { $raw = [string](Get-Content -LiteralPath $runsFile -Raw -Encoding UTF8) } catch { return @('?') }
    if (-not $raw.Trim()) { return @() }
    try { $parsed = ConvertFrom-Json -InputObject $raw } catch { return @('?') }
    $others = @()
    foreach ($r in @($parsed)) { if ($r -and ($KeepId -notcontains [string]$r.id)) { $others += [string]$r.id } }
    return $others
}
function Get-Main {
    @(Get-CimInstance Win32_Process -Filter ("Name='" + (Split-Path $exe -Leaf) + "'") | Where-Object {
        $_.ExecutablePath -eq $exe -and $_.CommandLine -notlike '*--remote-job*' -and $_.CommandLine -notlike '*--check*' -and
        $_.CommandLine -notlike '*--config-dir*' -and $_.CommandLine -notlike '*--setup*'
    })
}
function Stop-Main {
    $hosts = @()
    foreach ($p in @(Get-Main)) {
        $parent = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $p.ParentProcessId) -ErrorAction SilentlyContinue
        if ($parent -and $parent.Name -eq 'conhost.exe' -and $parent.CommandLine -like '*--headless*') { $hosts += $parent.ProcessId }
        Write-MoveLog ('stopping receiver main pid=' + $p.ProcessId)
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
    for ($i = 0; $i -lt 12; $i++) { if (@(Get-Main).Count -eq 0) { break }; Start-Sleep -Seconds 5 }
    if (@(Get-Main).Count -ne 0) { return $false }
    # The task's headless console normally ends with its only client. If it stays for 30 s, end just that console.
    for ($i = 0; $i -lt 6; $i++) { if (@($hosts | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue }).Count -eq 0) { break }; Start-Sleep -Seconds 5 }
    foreach ($h in $hosts) { if (Get-Process -Id $h -ErrorAction SilentlyContinue) { Stop-Process -Id $h -Force -ErrorAction SilentlyContinue } }
    return $true
}
function Start-Main {
    for ($i = 0; $i -lt 12; $i++) { if ((Get-ScheduledTask -TaskName $taskName).State -ne 'Running') { break }; Start-Sleep -Seconds 5 }
    Start-ScheduledTask -TaskName $taskName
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
        if ($main.Count -lt 1 -and ([DateTime]::UtcNow - $Since).TotalSeconds -gt 60) { return 'no receiver main process' }
        if ($main.Count -ge 1 -and $polls.Count -ge 2) { return 'OK' }
    }
    return 'timeout'
}
function Move-Claude {
    $path = Join-Path $env:USERPROFILE '.claude.json'
    if (-not (Test-Path -LiteralPath $path)) { Write-MoveLog 'claude: no settings file'; return }
    $text = [IO.File]::ReadAllText($path, $utf8)
    $moved = Get-MovedText $text $oldUrls $NewUrl '/mcp'
    if ($null -eq $moved) { Write-MoveLog 'claude: no old address in the settings'; return }
    if ($DryRun) { Write-MoveLog 'claude: DRYRUN would change the connection address'; return }
    $tmp = $path + '.' + $Label + '.tmp'
    [IO.File]::WriteAllText($tmp, $moved, $utf8)
    if ([IO.File]::ReadAllText($path, $utf8) -cne $text) { Remove-Item -LiteralPath $tmp; Write-MoveLog 'claude: NG the settings changed meanwhile; run again'; return }
    [IO.File]::Replace($tmp, $path, [NullString]::Value)
    Write-MoveLog 'claude: OK connection address changed (open a new conversation to use it)'
}

Write-MoveLog ('started pid=' + $PID + ' new=' + $NewUrl + ' keep=' + ($KeepId -join ',') + ' dryrun=' + [bool]$DryRun)
if ($NewUrl -notmatch '^https://[a-z0-9.-]+$') { Write-MoveLog 'ABORT: the new address must look like https://name.pages.dev'; exit 1 }
$status = 0
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
try { $status = [int](Invoke-WebRequest -Uri ($NewUrl + '/api/auth/me') -UseBasicParsing -TimeoutSec 20).StatusCode } catch {
    if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
}
if ($status -ne 401) { Write-MoveLog ('ABORT: the new server did not answer as expected (' + $status + '); nothing changed'); exit 1 }

if ($WithClaude) { Move-Claude }

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if (-not $task) { Write-MoveLog 'ABORT: no receiver task on this PC; nothing changed'; exit 1 }
$action = [string]$task.Actions[0].Execute + ' ' + [string]$task.Actions[0].Arguments
$found = [regex]::Match($action, '[A-Za-z]:\\[^"]*\\xandurbolte-receiver(-rs)?\.exe')
if (-not $found.Success) { Write-MoveLog 'ABORT: the task does not run the receiver exe; nothing changed'; exit 1 }
$exe = $found.Value
if (-not (Test-Path -LiteralPath $configPath)) { Write-MoveLog 'ABORT: config.json not found; nothing changed'; exit 1 }
$before = [IO.File]::ReadAllText($configPath, $utf8)
if ($null -eq (Get-MovedText $before $oldUrls $NewUrl '')) {
    if ($before.Contains('"' + $NewUrl + '"')) { Write-MoveLog 'RESULT=OK already on the new address'; exit 0 }
    Write-MoveLog 'ABORT: config.json has neither the old nor the new address; nothing changed'; exit 1
}

$deadline = (Get-Date).AddMinutes($MaxMinutes)
$ready = $false; $lastNote = ''
while ((Get-Date) -lt $deadline) {
    $others = @(Get-OtherRuns)
    $last = [string](Get-Content -LiteralPath $recvLog -Tail 1)
    $t = Get-LineTime $last
    $age = if ($t) { ([DateTime]::UtcNow - $t).TotalSeconds } else { 9999 }
    $note = 'other runs=' + $others.Count + ' last=' + (($last -split ' ', 2)[1])
    if ($note -ne $lastNote) { Write-MoveLog ('waiting: ' + $note); $lastNote = $note }
    if ($others.Count -eq 0 -and ($last -like '*No request.' -or $last -like '*Finish sent.') -and $age -lt 20) { $ready = $true; break }
    Start-Sleep -Seconds 3
}
if (-not $ready) { Write-MoveLog ('ABORT: requests still running after ' + $MaxMinutes + ' min; nothing changed'); exit 1 }
if ($DryRun) { Write-MoveLog ('DRYRUN ready: main=' + (@(Get-Main | ForEach-Object { $_.ProcessId }) -join ',') + '; nothing changed'); exit 0 }

# Read again right before writing (the settings may have changed while waiting).
$before = [IO.File]::ReadAllText($configPath, $utf8)
$after = Get-MovedText $before $oldUrls $NewUrl ''
if ($null -eq $after) { Write-MoveLog 'ABORT: config.json changed while waiting; nothing changed'; exit 1 }
$backup = $configPath + '.before-' + $Label + '-' + $stamp
Copy-Item -LiteralPath $configPath -Destination $backup
if (-not (Stop-Main)) { Write-MoveLog 'ABORT: receiver main did not stop; starting the task again'; Start-Main; exit 1 }
[IO.File]::WriteAllText($configPath, $after, $utf8)
$at = [DateTime]::UtcNow
Start-Main
Write-MoveLog ('address changed (old settings kept as ' + (Split-Path $backup -Leaf) + '); task started')
$why = Wait-Polls $at 240
if ($why -eq 'OK') { Write-MoveLog 'RESULT=OK the receiver is polling the new address'; exit 0 }

Write-MoveLog ('RESULT=NG ' + $why + '; putting the old address back')
Stop-Main | Out-Null
[IO.File]::WriteAllText($configPath, $before, $utf8)
$at = [DateTime]::UtcNow
Start-Main
Write-MoveLog ('ROLLBACK ' + (Wait-Polls $at 240))
exit 1
