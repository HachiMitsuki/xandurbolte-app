#Requires -Version 7.0
# Test harness for receiver/update.ps1 (run by tests/receiver-update.test.ts; ASCII only on purpose).
#
# It runs the real update.ps1 as a child process in a temporary folder. Only the three one-line wrappers
# around the task scheduler (Get-/Stop-/Start-ReceiverTask) are replaced by fakes, the mutex name and the
# wait times are swapped by text edits, and the "old receiver" and the "kept console" are real pwsh
# processes whose command lines look like the real ones. The task of this PC is never touched.
# Every text edit must match exactly once, so a rewrite of update.ps1 that breaks the harness fails loudly
# instead of silently testing something else.
#
# Prints one line:  RESULT_JSON={"scenario":...,"skipped":false,"checks":[{"name":...,"ok":...,"detail":...}]}
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Scenario,
    [string]$UpdateScript = (Join-Path $PSScriptRoot '..\receiver\update.ps1')
)

$ErrorActionPreference = 'Stop'
$checks = [Collections.Generic.List[object]]::new()

function Add-Check([string]$Name, [bool]$Ok, [string]$Detail = '') {
    $checks.Add([pscustomobject]@{ name = $Name; ok = $Ok; detail = $Detail })
}

function Write-Result([bool]$Skipped = $false) {
    $result = [pscustomobject]@{ scenario = $Scenario; skipped = $Skipped; checks = @($checks) }
    Write-Output ('RESULT_JSON=' + (ConvertTo-Json -InputObject $result -Compress -Depth 5))
}

if (-not $IsWindows) { Write-Result $true; return }

# ---- fakes for the task scheduler (state, calls and knobs live in $env:XB_FAKE_DIR) ----
$fakes = [ordered]@{
    'Get-ReceiverTaskState' = @'
function Get-ReceiverTaskState { return ([IO.File]::ReadAllText((Join-Path $env:XB_FAKE_DIR 'state.txt')).Trim()) }
'@
    'Stop-ReceiverTask'     = @'
function Stop-ReceiverTask {
    [IO.File]::AppendAllText((Join-Path $env:XB_FAKE_DIR 'calls.log'), "stop`n")
    $knobs = [IO.File]::ReadAllText((Join-Path $env:XB_FAKE_DIR 'knobs.json')) | ConvertFrom-Json
    if (-not $knobs.task_stays_running) { [IO.File]::WriteAllText((Join-Path $env:XB_FAKE_DIR 'state.txt'), 'Ready') }
    if ($knobs.stop_kills_holder) {
        $holderPid = [int][IO.File]::ReadAllText((Join-Path $env:XB_FAKE_DIR 'holder.pid'))
        Stop-Process -Id $holderPid -Force -ErrorAction SilentlyContinue
        Wait-Process -Id $holderPid -Timeout 10 -ErrorAction SilentlyContinue
    }
}
'@
    'Start-ReceiverTask'    = @'
function Start-ReceiverTask {
    [IO.File]::AppendAllText((Join-Path $env:XB_FAKE_DIR 'calls.log'), "start`n")
    $knobs = [IO.File]::ReadAllText((Join-Path $env:XB_FAKE_DIR 'knobs.json')) | ConvertFrom-Json
    $broken = $knobs.new_receiver_is_broken -and ([IO.File]::ReadAllText($receiverPath) -match 'NEW receiver')
    if ($broken) { [IO.File]::WriteAllText((Join-Path $env:XB_FAKE_DIR 'state.txt'), 'Ready'); return }
    [IO.File]::WriteAllText((Join-Path $env:XB_FAKE_DIR 'state.txt'), 'Running')
    [IO.File]::AppendAllText($logPath, [DateTime]::UtcNow.ToString('o') + ' No request.' + "`n")
}
'@
}

# Text edits: the mutex gets a private name (this PC has a real receiver), the waits get short.
$textEdits = @(
    @{ Pattern = '\$mutexName = ''Local\\XandurbolteReceiver-'' \+ \$identity'; Replacement = '$mutexName = $env:XB_TEST_MUTEX' }
    @{ Pattern = '(?m)^\$stopWaitSeconds = \d+'; Replacement = '$stopWaitSeconds = 3' }
    @{ Pattern = '(?m)^\$startWaitSeconds = \d+'; Replacement = '$startWaitSeconds = 3' }
    @{ Pattern = '(?m)^\$idleWaitSeconds = \d+'; Replacement = '$idleWaitSeconds = 10' }
)

function Get-FunctionAsts([string]$Text, [string]$Name) {
    $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseInput($Text, [ref]$null, [ref]$errors)
    if ($errors.Count -gt 0) { throw 'update.ps1 does not parse.' }
    return @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $Name }, $true))
}

function New-UpdateCopy([string]$Source, [string]$Destination) {
    $text = [IO.File]::ReadAllText($Source)
    $edits = foreach ($name in $fakes.Keys) {
        $found = Get-FunctionAsts $text $name
        if ($found.Count -ne 1) { throw ('function ' + $name + ' must be defined exactly once in update.ps1') }
        [pscustomobject]@{ Start = $found[0].Extent.StartOffset; End = $found[0].Extent.EndOffset; Text = $fakes[$name].TrimEnd() }
    }
    foreach ($edit in ($edits | Sort-Object Start -Descending)) {
        $text = $text.Substring(0, $edit.Start) + $edit.Text + $text.Substring($edit.End)
    }
    foreach ($edit in $textEdits) {
        $hits = [regex]::Matches($text, $edit.Pattern)
        if ($hits.Count -ne 1) { throw ('text edit must match exactly once: ' + $edit.Pattern) }
        $text = $text.Substring(0, $hits[0].Index) + $edit.Replacement + $text.Substring($hits[0].Index + $hits[0].Length)
    }
    # No call of a real scheduler cmdlet may be left (a hint in a message is fine).
    $left = @([Management.Automation.Language.Parser]::ParseInput($text, [ref]$null, [ref]$null).FindAll({
        param($node) $node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -match '^(Get|Start|Stop|Register|Unregister)-ScheduledTask$'
    }, $true))
    if ($left.Count -gt 0) { throw 'update.ps1 still calls the real task scheduler.' }
    [IO.File]::WriteAllText($Destination, $text, [Text.UTF8Encoding]::new($false))
}

# ---- scenario runner ----
$oldReceiverText = @'
param([string]$RemoteJob = '')
# OLD receiver (test double)
if ($RemoteJob) { Start-Sleep -Seconds 600; exit }
# XB_HOLD_MUTEX=0 stands for a receiver of another Windows session: its mutex is in that session's Local\ namespace, which the updater cannot open.
if ($env:XB_HOLD_MUTEX -ne '0') { $mutex = [Threading.Mutex]::new($true, $env:XB_TEST_MUTEX) }
Start-Sleep -Seconds 600
'@

function Start-TestProcess([string]$File, [string[]]$Extra = @()) {
    # Same shape as the real command lines: pwsh -NoProfile -NonInteractive -File "<file>" [-RemoteJob "<job>"]
    $arguments = @('-NoProfile', '-NonInteractive', '-File', ('"' + $File + '"')) + $Extra
    return Start-Process -FilePath (Join-Path $PSHOME 'pwsh.exe') -ArgumentList $arguments -WindowStyle Hidden -PassThru
}

function Test-Alive($Process) {
    if ($null -eq $Process) { return $false }
    $found = Get-Process -Id $Process.Id -ErrorAction SilentlyContinue
    return ($null -ne $found -and -not $found.HasExited)
}

function Invoke-UpdateScenario([hashtable]$Spec) {
    $root = Join-Path ([IO.Path]::GetTempPath()) ('xb-update-test-' + [guid]::NewGuid().ToString('N'))
    $cfg = Join-Path $root 'cfg'; $bin = Join-Path $root 'bin'; $fake = Join-Path $root 'fake'
    $started = [Collections.Generic.List[object]]::new()
    $result = $null
    try {
        foreach ($dir in @($cfg, $bin, $fake)) { [void](New-Item -ItemType Directory -Path $dir -Force) }
        $utf8 = [Text.UTF8Encoding]::new($false)
        $receiverFile = Join-Path $cfg 'xandurbolte-receiver.ps1'
        [IO.File]::WriteAllText((Join-Path $cfg 'config.json'), '{}', $utf8)
        [IO.File]::WriteAllText((Join-Path $cfg 'key.dpapi'), 'x', $utf8)
        [IO.File]::WriteAllText($receiverFile, $oldReceiverText, $utf8)
        if ($Spec.NewReceiver) { [IO.File]::WriteAllText((Join-Path $bin 'xandurbolte-receiver.ps1'), '# NEW receiver (test double)', $utf8) }
        New-UpdateCopy $UpdateScript (Join-Path $bin 'update.ps1')
        [IO.File]::WriteAllText((Join-Path $fake 'state.txt'), $Spec.State, $utf8)
        [IO.File]::WriteAllText((Join-Path $fake 'calls.log'), '', $utf8)
        [IO.File]::WriteAllText((Join-Path $fake 'knobs.json'), (ConvertTo-Json -InputObject $Spec.Knobs -Compress), $utf8)

        $env:XB_FAKE_DIR = $fake
        $env:XB_TEST_MUTEX = 'Local\XandurbolteReceiverTest-' + [guid]::NewGuid().ToString('N')
        $holder = $null; $launcher = $null
        if ($Spec.Holder) {
            $holdsMutex = ($Spec.HolderTakesMutex -ne $false)
            $env:XB_HOLD_MUTEX = $(if ($holdsMutex) { '1' } else { '0' })
            $holder = Start-TestProcess $receiverFile
            $started.Add($holder)
            [IO.File]::WriteAllText((Join-Path $fake 'holder.pid'), [string]$holder.Id, $utf8)
            if ($holdsMutex) {
                $probe = $null
                for ($i = 0; $i -lt 60; $i++) {
                    if ([Threading.Mutex]::TryOpenExisting($env:XB_TEST_MUTEX, [ref]$probe)) { $probe.Dispose(); break }
                    Start-Sleep -Milliseconds 250
                }
                if ($i -ge 60) { throw 'the test double of the old receiver did not take its mutex' }
            } else {
                # No mutex to wait for: wait until the process is up, then check it shows no mutex.
                for ($i = 0; $i -lt 60 -and -not (Test-Alive $holder); $i++) { Start-Sleep -Milliseconds 250 }
                Start-Sleep -Milliseconds 1500
                $probe = $null
                if ([Threading.Mutex]::TryOpenExisting($env:XB_TEST_MUTEX, [ref]$probe)) { $probe.Dispose(); throw 'the receiver of another session must not show a mutex' }
            }
        }
        if ($Spec.Launcher) {
            $launcher = Start-TestProcess $receiverFile @('-RemoteJob', ('"' + (Join-Path $cfg 'remote-job-test.dpapi') + '"'))
            $started.Add($launcher)
            Start-Sleep -Milliseconds 500
        }
        if ($Spec.Log -ne 'none') {
            $message = if ($Spec.Log -eq 'busy') { 'Request started.' } else { 'No request.' }
            [IO.File]::WriteAllText((Join-Path $cfg 'receiver.log'), [DateTime]::UtcNow.ToString('o') + ' ' + $message + "`n", $utf8)
        }

        $output = (& (Join-Path $PSHOME 'pwsh.exe') -NoProfile -NonInteractive -File (Join-Path $bin 'update.ps1') -ConfigDirectory $cfg 2>&1 | Out-String)
        $exitCode = $LASTEXITCODE
        $callsText = [IO.File]::ReadAllText((Join-Path $fake 'calls.log'))
        $result = [pscustomobject]@{
            Output        = $output
            ExitCode      = $exitCode
            State         = [IO.File]::ReadAllText((Join-Path $fake 'state.txt')).Trim()
            Calls         = (($callsText -split "`n" | Where-Object { $_ }) -join ',')
            ReceiverIsNew = ([IO.File]::ReadAllText($receiverFile) -match 'NEW receiver')
            ReceiverIsOld = ([IO.File]::ReadAllText($receiverFile) -match 'OLD receiver')
            HolderAlive   = (Test-Alive $holder)
            LauncherAlive = (Test-Alive $launcher)
        }
    } finally {
        foreach ($process in $started) { try { Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue } catch { } }
        Remove-Item Env:XB_FAKE_DIR, Env:XB_TEST_MUTEX, Env:XB_HOLD_MUTEX -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 300
        try { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }
    return $result
}

function Assert-Update($r, [bool]$Ok, [string]$State, [string]$Calls, [string]$Receiver) {
    $tail = ($r.Output -replace '\s+', ' ').Trim()
    Add-Check ('RESULT=' + $(if ($Ok) { 'OK' } else { 'NG' }) + ' and exit code') ($r.Output.Contains($(if ($Ok) { 'RESULT=OK' } else { 'RESULT=NG' })) -and ($r.ExitCode -eq $(if ($Ok) { 0 } else { 1 }))) $tail
    Add-Check ('task state at the end is ' + $State) ($r.State -ceq $State) ('state=' + $r.State)
    Add-Check ('scheduler calls are [' + $Calls + ']') ($r.Calls -ceq $Calls) ('calls=' + $r.Calls)
    Add-Check ('receiver file is the ' + $Receiver + ' one') $(if ($Receiver -ceq 'new') { $r.ReceiverIsNew } else { $r.ReceiverIsOld }) ('new=' + $r.ReceiverIsNew + ' old=' + $r.ReceiverIsOld)
}

$running = @{ State = 'Running'; Holder = $true; Launcher = $false; Log = 'idle'; NewReceiver = $true; Knobs = @{ stop_kills_holder = $true } }
function Copy-Spec([hashtable]$Base, [hashtable]$Change) {
    $copy = $Base.Clone()
    foreach ($key in $Change.Keys) { $copy[$key] = $Change[$key] }
    return $copy
}

switch ($Scenario) {
    'command-lines' {
        $text = [IO.File]::ReadAllText($UpdateScript)
        $found = Get-FunctionAsts $text 'Test-ReceiverCommandLine'
        Add-Check 'update.ps1 defines Test-ReceiverCommandLine' ($found.Count -eq 1) ('found=' + $found.Count)
        if ($found.Count -eq 1) {
            $receiverPath = 'C:\Users\x\AppData\Local\xandurbolte-receiver\xandurbolte-receiver.ps1'
            Invoke-Expression $found[0].Extent.Text
            $p = $receiverPath
            $cases = @(
                @{ Name = 'task action (quoted path)'; Line = ('"C:\Program Files\PowerShell\7\pwsh.exe" -NoProfile -NonInteractive -WindowStyle Hidden -File "' + $p + '"'); Expect = $true }
                @{ Name = 'unquoted path'; Line = ('pwsh.exe -File ' + $p); Expect = $true }
                @{ Name = 'path in other letter case'; Line = ('pwsh.exe -file "' + $p.ToUpper() + '"'); Expect = $true }
                @{ Name = 'kept hidden console (-RemoteJob)'; Line = ('pwsh.exe -NoProfile -NonInteractive -File "' + $p + '" -RemoteJob "C:\x\remote-job-1.dpapi"'); Expect = $false }
                @{ Name = 'kept hidden console (-REMOTEJOB, upper case)'; Line = ('pwsh.exe -File "' + $p + '" -REMOTEJOB "C:\x\y"'); Expect = $false }
                @{ Name = 'another script'; Line = 'pwsh.exe -File "C:\other\foo.ps1"'; Expect = $false }
                @{ Name = 'a backup next to the receiver file'; Line = ('pwsh.exe -File "' + $p + '.bak"'); Expect = $false }
                @{ Name = 'empty command line'; Line = ''; Expect = $false }
                @{ Name = 'null command line'; Line = $null; Expect = $false }
            )
            foreach ($case in $cases) {
                $got = Test-ReceiverCommandLine $case.Line
                Add-Check ($case.Name + ' => ' + $case.Expect) ($got -eq $case.Expect) ('got=' + $got)
            }
        }
    }
    'plain-update' {
        $r = Invoke-UpdateScenario $running
        Assert-Update $r $true 'Running' 'stop,start' 'new'
    }
    'kept-console-update' {
        # A hidden console left open after a request (-RemoteJob) survives the stop. It is no receiver:
        # the update must go on, and must not close it.
        $r = Invoke-UpdateScenario (Copy-Spec $running @{ Launcher = $true })
        Assert-Update $r $true 'Running' 'stop,start' 'new'
        Add-Check 'the kept console is still alive' $r.LauncherAlive ''
    }
    'old-receiver-stays' {
        # The old receiver does not end after the stop. The update must fail without starting a second one.
        $r = Invoke-UpdateScenario (Copy-Spec $running @{ Knobs = @{ stop_kills_holder = $false } })
        Assert-Update $r $false 'Ready' 'stop' 'old'
        Add-Check 'says the old receiver did not exit' $r.Output.Contains('did not exit') ''
        Add-Check 'says it was not started a second time' $r.Output.Contains('not started a second time') ''
        Add-Check 'the old receiver is still alive' $r.HolderAlive ''
    }
    'old-receiver-other-session' {
        # The old receiver runs in another Windows session: the updater sees its command line but not its
        # mutex (Local\ is per session). It does not end after the stop. The update fails, and the recovery
        # must not start a second receiver next to it.
        $r = Invoke-UpdateScenario (Copy-Spec $running @{ HolderTakesMutex = $false; Knobs = @{ stop_kills_holder = $false } })
        Assert-Update $r $false 'Ready' 'stop' 'old'
        Add-Check 'says the old receiver did not exit' $r.Output.Contains('did not exit') ''
        Add-Check 'says it was not started a second time' $r.Output.Contains('not started a second time') ''
        Add-Check 'the old receiver is still alive' $r.HolderAlive ''
    }
    'task-stays-running' {
        $r = Invoke-UpdateScenario (Copy-Spec $running @{ Knobs = @{ stop_kills_holder = $true; task_stays_running = $true } })
        Assert-Update $r $false 'Running' 'stop' 'old'
        Add-Check 'says the task was left as it is' $r.Output.Contains('left as it is') ''
    }
    'new-receiver-wont-start' {
        # The new receiver never writes a log line (twice). The old file goes back and the task starts again.
        $r = Invoke-UpdateScenario (Copy-Spec $running @{ Knobs = @{ stop_kills_holder = $true; new_receiver_is_broken = $true } })
        Assert-Update $r $false 'Running' 'stop,start,start,start' 'old'
        Add-Check 'says the old receiver file was put back' $r.Output.Contains('old receiver file was put back') ''
        Add-Check 'says the old receiver was started again' $r.Output.Contains('old receiver was started again') ''
    }
    'failed-copy' {
        # The new receiver file is missing, so the copy fails after the task was stopped (the shape of the
        # real incident: stopped, then a failure). The task must be started again.
        $r = Invoke-UpdateScenario (Copy-Spec $running @{ NewReceiver = $false })
        Assert-Update $r $false 'Running' 'stop,start' 'old'
        Add-Check 'says the old receiver was started again' $r.Output.Contains('old receiver was started again') ''
    }
    'request-running' {
        # A request is running: nothing may be stopped.
        $r = Invoke-UpdateScenario (Copy-Spec $running @{ Log = 'busy' })
        Assert-Update $r $false 'Running' '' 'old'
        Add-Check 'says a request is running' $r.Output.Contains('A request is running') ''
        Add-Check 'the old receiver is still alive' $r.HolderAlive ''
    }
    'receiver-not-running' {
        $r = Invoke-UpdateScenario (Copy-Spec $running @{ State = 'Ready'; Holder = $false; Log = 'none'; Knobs = @{} })
        Assert-Update $r $true 'Running' 'start' 'new'
    }
    default { Add-Check ('known scenario ' + $Scenario) $false 'unknown scenario' }
}

Write-Result
