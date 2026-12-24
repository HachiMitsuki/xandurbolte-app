#Requires -Version 7.0
# Legacy version. Do not install. It bypasses permission prompts and does not verify request signatures.
# Use the new receiver in receiver-rs/ instead.
[CmdletBinding()]
param(
    [string]$ConfigDirectory = (Join-Path $env:LOCALAPPDATA 'xandurbolte-receiver')
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$failureMessage = 'Update failed. Check files and task permissions.'
$taskName = 'Xandurbolte Receiver'
$configPath = Join-Path $ConfigDirectory 'config.json'
$keyPath = Join-Path $ConfigDirectory 'key.dpapi'
$logPath = Join-Path $ConfigDirectory 'receiver.log'
$receiverPath = Join-Path $ConfigDirectory 'xandurbolte-receiver.ps1'
$runsPath = Join-Path $ConfigDirectory 'desktop-runs.json'
$stoppedTask = $false       # this script stopped the task, so a failure must not leave it stopped
$replacedReceiver = $false  # the new receiver file was copied over the old one
$previousReceiver = $null   # bytes of the old receiver file, to put back

function Test-RemoteRunActive {
    # A request of the remote-control mode runs in a hidden console that the receiver started; stopping
    # the receiver's task may end it too, so the update waits until no such run is listed.
    if (-not (Test-Path -LiteralPath $runsPath -PathType Leaf)) { return $false }
    try { return @(([IO.File]::ReadAllText($runsPath) | ConvertFrom-Json -ErrorAction Stop) | Where-Object { [string]$_.kind -ceq 'remote' }).Count -gt 0 }
    catch { return $true }
}

# Fixed messages of Write-ReceiverLog in xandurbolte-receiver.ps1 after which the
# receiver only sleeps at least 60 seconds until its next claim. Any other last line may
# mean a request is being claimed, run headless, sent to the desktop app or reported back,
# so the update waits or stops. A request that runs in the desktop app is written to
# desktop-runs.json before 'Desktop run watching.', so a new receiver keeps watching it.
$idleMessages = @(
    'No request.'
    'Claim rejected.'
    'Cycle failed.'
    'Finish unavailable; will retry.'
    'Finish connection failed; will retry.'
    'Finish rejected; protected result archived.'
    'Opened in desktop app.'
    'Desktop app not installed; not opened.'
    'Desktop app open failed.'
    'Desktop run watching.'
    'Desktop runs file unreadable; set aside.'
)
# 'Finish sent.' ends a cycle only right after 'Request finished; result saved.'; when
# it resends an older result at the start of a cycle, a claim follows at once.
$finishedMessage = 'Request finished; result saved.'
$stoppedMessage = 'Receiver stopped; check configuration or running instance.'
$idleFreshSeconds = 45   # an idle line this recent leaves at least 15 s before the next claim
$idleWaitSeconds = 120   # one sleep (60 s) plus a slow claim (45 s) plus margin
$stopWaitSeconds = 30
$startWaitSeconds = 90   # startup plus a first claim that may take 45 s

function Get-ReceiverTaskState { return [string](Get-ScheduledTask -TaskName $taskName).State }
function Stop-ReceiverTask { Stop-ScheduledTask -TaskName $taskName }
function Start-ReceiverTask { Start-ScheduledTask -TaskName $taskName }

function Test-ReceiverMutex {
    # Every receiver holds this mutex for its whole life, and a new instance stops at
    # once while it exists.
    $handle = $null
    try {
        if ([Threading.Mutex]::TryOpenExisting($mutexName, [ref]$handle)) { return $true }
    } catch [UnauthorizedAccessException] { return $true }
    finally { if ($null -ne $handle) { $handle.Dispose() } }
    return $false
}

function Test-ReceiverCommandLine([string]$CommandLine) {
    # True for a command line that runs the receiver loop: -File "<receiver file>". The hidden console
    # that Start-RemoteRun opens for one request (and keeps open after it, so the app's session stays
    # connected) runs the same file with -RemoteJob "<job file>". It takes no mutex and claims nothing,
    # so it is no receiver: counting it made the update wait 30 s for a process that stays, then fail.
    if ([string]::IsNullOrEmpty($CommandLine)) { return $false }
    if ($CommandLine -match '(?i)(^|\s)-RemoteJob(\s|$)') { return $false }
    return $CommandLine -match ('(?i)-File\s+"?' + [regex]::Escape($receiverPath) + '"?(\s|$)')
}

function Test-ReceiverProcess {
    # The mutex tells that a receiver lives; the process list also finds an instance in another session.
    if (Test-ReceiverMutex) { return $true }
    $found = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'pwsh.exe'" |
        Where-Object { Test-ReceiverCommandLine $_.CommandLine })
    return $found.Count -gt 0
}

function Restore-ReceiverAfterFailure {
    # Runs when the update failed after it had stopped the task, so that a failed update never leaves
    # the receiver stopped (it once did, for about 6 h 45 min: nobody picked up requests). If a receiver
    # runs, nothing is touched. Otherwise the old receiver file is put back when the new one was already
    # copied, and the task is started once more. Never throws; says what it did, and warns when the
    # receiver may be stopped. A receiver counts as running by the same test that failed the update
    # (Test-ReceiverProcess: the mutex or the process list). The mutex alone lives in the Local\ namespace
    # of this session, so it misses an old receiver of another Windows session; starting the task then
    # would run two receivers on the same files.
    try {
        if ((Get-ReceiverTaskState) -ceq 'Running') {
            Write-Output 'The receiver task is running; it was left as it is.'
            return
        }
        if (Test-ReceiverProcess) {
            Write-Output 'An old receiver is still running outside its task; it was not started a second time.'
            return
        }
        if ($replacedReceiver -and $null -ne $previousReceiver) {
            [IO.File]::WriteAllBytes($receiverPath, $previousReceiver)
            Write-Output 'The old receiver file was put back.'
        }
        $since = [DateTime]::UtcNow
        Start-ReceiverTask
        $line = Wait-ReceiverStart $since
        if ($null -ne $line) {
            Write-Output ('The old receiver was started again. First receiver log line: ' + $line)
        } else {
            Write-Output ('WARNING: the receiver may be stopped. Start it by hand: Start-ScheduledTask -TaskName ''' + $taskName + '''')
        }
    } catch {
        Write-Output ('WARNING: the receiver may be stopped. Start it by hand: Start-ScheduledTask -TaskName ''' + $taskName + '''')
    }
}

function Read-LogTail {
    # Emits the last complete log lines, oldest first, as Time (UTC or null) and Message.
    if (-not (Test-Path -LiteralPath $logPath -PathType Leaf)) { return }
    $share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
    $stream = [IO.FileStream]::new($logPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
    try {
        $offset = [Math]::Max([long]0, $stream.Length - 8192)
        [void]$stream.Seek($offset, [IO.SeekOrigin]::Begin)
        $buffer = [byte[]]::new([int]($stream.Length - $offset))
        $read = 0
        while ($read -lt $buffer.Length) {
            $count = $stream.Read($buffer, $read, $buffer.Length - $read)
            if ($count -le 0) { break }
            $read += $count
        }
    } finally { $stream.Dispose() }
    $lines = [Collections.Generic.List[string]]([Text.Encoding]::UTF8.GetString($buffer, 0, $read) -split '\n')
    # The last piece is empty or a line still being written; the first may be cut off.
    $lines.RemoveAt($lines.Count - 1)
    if ($offset -gt 0 -and $lines.Count -gt 0) { $lines.RemoveAt(0) }
    foreach ($line in $lines) {
        $line = $line.TrimEnd("`r")
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $space = $line.IndexOf(' ')
        $time = [DateTime]::MinValue
        if ($space -gt 0 -and [DateTime]::TryParse($line.Substring(0, $space), [Globalization.CultureInfo]::InvariantCulture,
                [Globalization.DateTimeStyles]::RoundtripKind, [ref]$time) -and $time.Kind -eq [DateTimeKind]::Utc) {
            [pscustomobject]@{ Time = $time; Message = $line.Substring($space + 1) }
        } else {
            [pscustomobject]@{ Time = $null; Message = $line }
        }
    }
}

function Get-LogVerdict([object[]]$Entries) {
    # idle: the receiver sleeps after a recent line. busy: a request may be running.
    # wait: not decidable yet (old idle line, a claim about to start, another instance
    # stopped while this one may be busy, or no line yet); look again later.
    if ($Entries.Count -eq 0) { return 'wait' }
    $last = $Entries[$Entries.Count - 1]
    if ($null -eq $last.Time) { return 'busy' }
    if ($last.Message -ceq $stoppedMessage) { return 'wait' }
    if ($last.Message -ceq 'Finish sent.') {
        if ($Entries.Count -lt 2 -or $Entries[$Entries.Count - 2].Message -cne $finishedMessage) { return 'wait' }
    } elseif ($last.Message -cnotin $idleMessages) { return 'busy' }
    if (([DateTime]::UtcNow - $last.Time).TotalSeconds -le $idleFreshSeconds) { return 'idle' }
    return 'wait'
}

function Wait-ReceiverGone {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ((Get-ReceiverTaskState) -ceq 'Running' -or (Test-ReceiverProcess)) {
        if ($timer.Elapsed.TotalSeconds -ge $stopWaitSeconds) { return $false }
        Start-Sleep -Milliseconds 250
    }
    return $true
}

function Wait-ReceiverStart([DateTime]$Since) {
    # Returns the first line the new instance wrote while its task still runs, or null.
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt $startWaitSeconds) {
        Start-Sleep -Milliseconds 500
        $new = @(Read-LogTail | Where-Object { $null -ne $_.Time -and $_.Time -ge $Since })
        if ($new.Count -eq 0) { continue }
        if (@($new | Where-Object { $_.Message -ceq $stoppedMessage }).Count -gt 0) { return $null }
        if ((Get-ReceiverTaskState) -ceq 'Running') { return $new[0].Message }
        return $null
    }
    return $null
}

try {
    if (-not $IsWindows) {
        $failureMessage = 'Windows is required.'
        throw 'Update failed.'
    }
    if (-not (Test-Path -LiteralPath $configPath -PathType Leaf) -or -not (Test-Path -LiteralPath $keyPath -PathType Leaf)) {
        $failureMessage = 'Not installed.'
        throw 'Update failed.'
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $mutexName = 'Local\XandurbolteReceiver-' + $identity
    if (Test-RemoteRunActive) {
        $failureMessage = 'A request is running in a hidden console; try again later.'
        throw 'Update failed.'
    }

    # Replace only while the receiver sleeps between cycles. When no receiver runs at
    # all, nothing can be interrupted and the log does not matter.
    if ((Get-ReceiverTaskState) -ceq 'Running' -or (Test-ReceiverProcess)) {
        $timer = [Diagnostics.Stopwatch]::StartNew()
        $announced = $false
        while ($true) {
            $verdict = Get-LogVerdict @(Read-LogTail)
            if ($verdict -ceq 'idle') { break }
            if ($verdict -ceq 'busy') {
                $failureMessage = 'A request is running; try again later.'
                throw 'Update failed.'
            }
            if ($timer.Elapsed.TotalSeconds -ge $idleWaitSeconds) {
                $failureMessage = 'Could not confirm that the receiver is idle; try again later.'
                throw 'Update failed.'
            }
            if (-not $announced) {
                Write-Output ('Waiting up to ' + $idleWaitSeconds + ' seconds for the receiver to be idle.')
                $announced = $true
            }
            Start-Sleep -Milliseconds 500
        }
    }

    # Start the new copy only after every old instance has exited, then confirm that it
    # wrote a new log line and its task still runs. Start it once more if not. From the
    # moment the task is stopped, any failure ends in Restore-ReceiverAfterFailure (below).
    if ((Get-ReceiverTaskState) -ceq 'Running') { $stoppedTask = $true; Stop-ReceiverTask }
    if (-not (Wait-ReceiverGone)) {
        $failureMessage = 'Old receiver did not exit within ' + $stopWaitSeconds + ' seconds.'
        throw 'Update failed.'
    }
    if (Test-Path -LiteralPath $receiverPath -PathType Leaf) { $previousReceiver = [IO.File]::ReadAllBytes($receiverPath) }
    $replacedReceiver = $true
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'xandurbolte-receiver.ps1') -Destination $receiverPath -Force
    $firstLine = $null
    for ($attempt = 1; $attempt -le 2 -and $null -eq $firstLine; $attempt++) {
        if ($attempt -eq 2) {
            Write-Output 'Receiver did not start; starting it once more.'
            if ((Get-ReceiverTaskState) -ceq 'Running') { Stop-ReceiverTask }
            if (-not (Wait-ReceiverGone)) {
                $failureMessage = 'Receiver did not stop within ' + $stopWaitSeconds + ' seconds.'
                throw 'Update failed.'
            }
        }
        $since = [DateTime]::UtcNow
        Start-ReceiverTask
        $firstLine = Wait-ReceiverStart $since
    }
    if ($null -eq $firstLine) {
        $failureMessage = 'Receiver did not start; check receiver.log and the task.'
        throw 'Update failed.'
    }
    Write-Output ('First receiver log line: ' + $firstLine)
} catch {
    Write-Output $failureMessage
    if ($stoppedTask) { Restore-ReceiverAfterFailure }
    Write-Output 'RESULT=NG'
    exit 1
}
Write-Output 'RESULT=OK'
