#Requires -Version 7.0
# Legacy version. Do not install. It bypasses permission prompts and does not verify request signatures.
# Use the new receiver in receiver-rs/ instead.
[CmdletBinding()]
param(
    [switch]$Once,
    [string]$ConfigDirectory = (Join-Path $env:LOCALAPPDATA 'xandurbolte-receiver'),
    # Internal: the receiver starts itself with this in a hidden console to run one remote-control request.
    [string]$RemoteJob = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$configPath = Join-Path $ConfigDirectory 'config.json'
$keyPath = Join-Path $ConfigDirectory 'key.dpapi'
$outboxPath = Join-Path $ConfigDirectory 'finish.dpapi'
$logPath = Join-Path $ConfigDirectory 'receiver.log'
# Requests sent to the desktop app that have not finished yet (request and session IDs and times only).
$runsPath = Join-Path $ConfigDirectory 'desktop-runs.json'
# Hidden consoles of finished remote-control runs, kept open so their sessions stay connected in the app.
$keptPath = Join-Path $ConfigDirectory 'remote-kept.json'
$script:machineSecret = $null
$script:lastLogAt = [DateTime]::UtcNow

function Write-ReceiverLog([string]$Message) {
    # Only fixed messages enter the log. Never log HTTP bodies, prompts or exceptions.
    # update.ps1 reads the last line and expects the next claim at least 60 s after it.
    $script:lastLogAt = [DateTime]::UtcNow
    try {
        $line = [DateTime]::UtcNow.ToString('o') + ' ' + $Message + [Environment]::NewLine
        $size = [Text.Encoding]::UTF8.GetByteCount($line)
        if ((Test-Path -LiteralPath $logPath) -and ((Get-Item -LiteralPath $logPath).Length + $size -gt 1MB)) {
            [IO.File]::WriteAllText($logPath, '', [Text.UTF8Encoding]::new($false))
        }
        [IO.File]::AppendAllText($logPath, $line, [Text.UTF8Encoding]::new($false))
    } catch { }
}

function Read-ProtectedText([string]$Path) {
    $secure = ConvertTo-SecureString ([IO.File]::ReadAllText($Path))
    $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer); $secure.Dispose() }
}

function Write-ProtectedText([string]$Path, [string]$Text) {
    $secure = ConvertTo-SecureString $Text -AsPlainText -Force
    try {
        $encrypted = ConvertFrom-SecureString $secure
        $temporary = $Path + '.tmp'
        [IO.File]::WriteAllText($temporary, $encrypted, [Text.UTF8Encoding]::new($false))
        [IO.File]::Move($temporary, $Path, $true)
    } finally { $secure.Dispose() }
}

function Limit-Text([string]$Text, [int]$Maximum) {
    $builder = [Text.StringBuilder]::new()
    $count = 0
    foreach ($rune in $Text.EnumerateRunes()) {
        if ($count -ge $Maximum) { break }
        [void]$builder.Append($rune.ToString())
        $count++
    }
    return $builder.ToString()
}

function Get-CommandProgram([string]$Command) {
    # The program part of an "open" command such as "C:\...\claude.exe" "%1": inside the quotes, else up to
    # ".exe" (a path with spaces may be written without quotes), else up to the first space. %VAR% is expanded.
    # $null unless it is a full path (C:\... or \\server\...): a bare name is looked up by Windows, so it is
    # not judged missing here. Same rules as command_program in receiver-rs/src/winapi.rs.
    $text = $Command.TrimStart()
    if ($text.StartsWith('"')) {
        $program = $text.Substring(1).Split('"')[0]
    } else {
        $end = $text.IndexOf('.exe', [StringComparison]::OrdinalIgnoreCase)
        $program = if ($end -ge 0) { $text.Substring(0, $end + 4) } else { @($text -split '\s+')[0] }
    }
    $program = [Environment]::ExpandEnvironmentVariables($program.Trim())
    if ($program -and [IO.Path]::IsPathFullyQualified($program)) { return $program }
    return $null
}

function Test-DesktopAppInstalled([string]$Scheme = 'claude') {
    # Whether a program opens claude:// links (the Claude desktop app). Opening one on a PC without it makes
    # Windows show a dialog after every request ("choose an app", seen in Windows Sandbox on 2026-12-18); a link
    # whose registered program was removed cannot open either, so it counts as no app. Same check as the Rust
    # receiver (receiver-rs/src/winapi.rs): the "open" command's program must exist; the Store app has no
    # command but has a name. ASSOCF_INIT_IGNOREUNKNOWN keeps the "choose an app" fallback from counting.
    if (-not ('XandurbolteAssoc' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class XandurbolteAssoc {
    [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)]
    static extern int AssocQueryStringW(int flags, int kind, string assoc, string extra, StringBuilder output, ref uint length);
    // ASSOCF_IS_PROTOCOL (0x1000) | ASSOCF_INIT_IGNOREUNKNOWN (0x400)
    public static string Query(string scheme, int kind, string verb) {
        uint length = 0;
        if (AssocQueryStringW(0x1400, kind, scheme, verb, null, ref length) < 0 || length <= 1) return null;
        var output = new StringBuilder((int)length);
        if (AssocQueryStringW(0x1400, kind, scheme, verb, output, ref length) < 0) return null;
        var text = output.ToString();
        return text.Trim().Length == 0 ? null : text;
    }
}
'@
    }
    $command = [XandurbolteAssoc]::Query($Scheme, 1, 'open')   # ASSOCSTR_COMMAND
    if ($null -eq $command) { return $null -ne [XandurbolteAssoc]::Query($Scheme, 4, $null) }   # ASSOCSTR_FRIENDLYAPPNAME
    $program = Get-CommandProgram $command
    return (-not $program) -or (Test-Path -LiteralPath $program -PathType Leaf)
}

function Open-InDesktop([string]$SessionId) {
    if ($script:config.open_in_desktop -eq $false) { return }
    if ($SessionId -cmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') {
        if (-not (Test-DesktopAppInstalled)) { Write-ReceiverLog 'Desktop app not installed; not opened.'; return }
        try {
            Start-Process -FilePath ('claude://resume?session=' + $SessionId) -ErrorAction Stop
            Write-ReceiverLog 'Opened in desktop app.'
        } catch { Write-ReceiverLog 'Desktop app open failed.' }
    }
}

# --- Running requests inside the Claude desktop app (config.json "run_in_desktop": true) ---
# The app has no link that both starts and sends a prompt, so the receiver opens the new-session
# page (or the existing session), puts the prompt into the message box and presses Send through
# Windows UI Automation. No keystrokes are sent, so text the person types elsewhere is never touched.
# If anything does not check out before Send, the request runs headless (claude -p) as before.
$script:uiNames = @{
    Prompt    = -join [char[]]@(0x30D7, 0x30ED, 0x30F3, 0x30D7, 0x30C8)
    Send      = -join [char[]]@(0x9001, 0x4FE1)
    Worktree  = -join [char[]]@(0x30EF, 0x30FC, 0x30AF, 0x30C4, 0x30EA, 0x30FC)
    EnvPrefix = -join [char[]]@(0x74B0, 0x5883, 0xFF1A)
}

function Get-ClaudeHome {
    if ($env:CLAUDE_CONFIG_DIR) { return $env:CLAUDE_CONFIG_DIR }
    return (Join-Path $HOME '.claude')
}

function Wait-DesktopCondition([scriptblock]$Check, [int]$Seconds) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.Elapsed.TotalSeconds -lt $Seconds) {
        try { $value = & $Check; if ($value) { return $value } } catch { }
        Start-Sleep -Milliseconds 300
    }
    return $null
}

function Get-DesktopRoot {
    $app = Get-Process -Name Claude -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if (-not $app) { return $null }
    $root = [Windows.Automation.AutomationElement]::FromHandle($app.MainWindowHandle)
    # Chromium builds the page's accessibility tree only after a client asks for it.
    [void]$root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
    return $root
}

function Find-DesktopElement([object]$Root, [string]$Type, [string]$Name) {
    $byType = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::$Type)
    $byName = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Name)
    return $Root.FindFirst([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.AndCondition]::new($byType, $byName))
}

function Get-DesktopValue([object]$Element) {
    try { return [string]$Element.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value } catch { return $null }
}

function Get-DesktopPane([object]$Element, [object]$Root) {
    # The split-view pane that holds $Element (class "dframe-pane"), or the whole window without a split.
    # Every later lookup stays inside it, so a button of the session shown beside it is never pressed.
    $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
    $node = $Element
    for ($depth = 0; $depth -lt 40 -and $null -ne $node; $depth++) {
        if ([string]$node.Current.ClassName -match '(^|\s)dframe-pane(\s|$)') { return $node }
        $node = $walker.GetParent($node)
    }
    return $Root
}

function Get-DesktopPaneCount([object]$Root) {
    # How many split-view panes (class "dframe-pane") the window shows; 0 or 1 means no split view.
    $count = 0
    foreach ($node in $Root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)) {
        if ([string]$node.Current.ClassName -match '(^|\s)dframe-pane(\s|$)') { $count++ }
    }
    return $count
}

function Find-DesktopTarget([object]$Root, [string]$Marker, [string]$RenameButton) {
    # The one message box this run may type into, with its pane: for a new request the box holding
    # this request's marker; for a reply the empty box in the pane titled with the session's name.
    # The page address is not used: with a split view it can keep showing another session.
    $byType = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Edit)
    $byName = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $script:uiNames.Prompt)
    $found = @()
    $paneCount = $null
    foreach ($box in $Root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.AndCondition]::new($byType, $byName))) {
        $value = Get-DesktopValue $box
        if ($null -eq $value) { continue }
        $pane = Get-DesktopPane $box $Root
        if ($Marker) {
            if ($value.Trim() -ceq $Marker) { $found += [pscustomobject]@{ Box = $box; Pane = $pane } }
        } elseif (-not $value.Trim() -and $RenameButton) {
            $titled = Find-DesktopElement $pane 'Button' $RenameButton
            if (-not $titled) {
                # Without a split view the Microsoft Store build (6.28899) shows the session's title
                # button in the window title bar, outside the pane. Only then may the whole window be
                # searched; with two panes the title bar could belong to the other session.
                if ($null -eq $paneCount) { $paneCount = Get-DesktopPaneCount $Root }
                if ($paneCount -le 1) { $titled = Find-DesktopElement $Root 'Button' $RenameButton }
            }
            if ($titled) { $found += [pscustomobject]@{ Box = $box; Pane = $pane } }
        }
    }
    if ($found.Count -eq 1) { return $found[0] }
    return $null
}

function ConvertTo-ComparableText([string]$Text) {
    # The message box may change line breaks and turn full-width parentheses into half-width ones.
    return (($Text -replace '\s+', '') -replace [string][char]0xFF08, '(') -replace [string][char]0xFF09, ')'
}

function Clear-DesktopPrompt([object]$Box) {
    try { $Box.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue('') } catch { }
}

function Get-DesktopSessionEntries {
    # The app's own Claude processes, from the registry Claude Code keeps in ~/.claude/sessions.
    Get-ClaudeSessionEntries 'claude-desktop'
}

function Get-ClaudeSessionEntries([string]$Entrypoint) {
    # Running Claude Code processes of one kind ('claude-desktop': the app's own; 'cli': started from a
    # console, such as the remote-control runs of this receiver), from ~/.claude/sessions.
    $registry = Join-Path (Get-ClaudeHome) 'sessions'
    if (-not (Test-Path -LiteralPath $registry -PathType Container)) { return }
    foreach ($file in [IO.Directory]::EnumerateFiles($registry, '*.json')) {
        try {
            $entry = [IO.File]::ReadAllText($file) | ConvertFrom-Json -ErrorAction Stop
            if ($entry.entrypoint -cne $Entrypoint) { continue }
            if ($Entrypoint -ceq 'claude-desktop' -and [string]$entry.hostSessionId -notlike 'local_*') { continue }
            $process = Get-Process -Id ([int]$entry.pid) -ErrorAction SilentlyContinue
            if (-not $process) { continue }
            # After a restart a left-over file may name a pid that another process now uses; the file
            # records its process start (procStart, a FILETIME), so a mismatch means the session is gone.
            if ($entry.procStart) {
                $startedAt = $null
                try { $startedAt = [string]$process.StartTime.ToFileTimeUtc() } catch { }
                if ($null -ne $startedAt -and $startedAt -cne [string]$entry.procStart) { continue }
            }
            $entry
        } catch { }
    }
}

function Find-DesktopSessionTitle([string]$SessionId) {
    # The app's title of the session whose Claude Code transcript id is $SessionId (from the app's
    # own session file), or $null while the app has not taken the session in.
    # The installer build keeps these files in %APPDATA%\Claude. The Microsoft Store build has no
    # %APPDATA%\Claude and keeps them in %LOCALAPPDATA%\Claude-Data\<package folder>, so both are searched.
    $stores = @(Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Claude\claude-code-sessions')
    $packaged = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Claude-Data'
    if (Test-Path -LiteralPath $packaged -PathType Container) {
        foreach ($folder in [IO.Directory]::EnumerateDirectories($packaged)) { $stores += [IO.Path]::Combine($folder, 'claude-code-sessions') }
    }
    $needle = '"cliSessionId":"' + $SessionId + '"'
    foreach ($store in $stores) {
        if (-not (Test-Path -LiteralPath $store -PathType Container)) { continue }
        foreach ($file in [IO.Directory]::EnumerateFiles($store, 'local_*.json', [IO.SearchOption]::AllDirectories)) {
            try {
                $text = [IO.File]::ReadAllText($file)
                if (-not $text.Contains($needle)) { continue }
                $meta = $text | ConvertFrom-Json -ErrorAction Stop
                if ($meta.isArchived -ne $true -and [string]$meta.sessionId -like 'local_*' -and [string]$meta.title) { return [string]$meta.title }
            } catch { }
        }
    }
    return $null
}

function Read-DesktopReply([string]$SessionId, [DateTime]$Since) {
    $projects = Join-Path (Get-ClaudeHome) 'projects'
    $path = $null
    foreach ($folder in [IO.Directory]::EnumerateDirectories($projects)) {
        $candidate = [IO.Path]::Combine($folder, $SessionId + '.jsonl')
        if ([IO.File]::Exists($candidate)) { $path = $candidate; break }
    }
    if (-not $path) { return $null }
    $since = $Since.ToUniversalTime()
    $reply = $null
    foreach ($line in [IO.File]::ReadAllLines($path)) {
        if (-not $line.Contains('"type":"assistant"')) { continue }
        # Read the time from the raw text: ConvertFrom-Json would turn it into a local DateTime.
        if ($line -notmatch '"timestamp":"([^"]+)"') { continue }
        try { $at = [DateTime]::Parse($Matches[1], [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind).ToUniversalTime() } catch { continue }
        if ($at -lt $since) { continue }
        try { $entry = $line | ConvertFrom-Json -ErrorAction Stop } catch { continue }
        $text = (@($entry.message.content | Where-Object { $_.type -eq 'text' } | ForEach-Object { [string]$_.text }) -join [Environment]::NewLine).Trim()
        if ($text) { $reply = $text }
    }
    return $reply
}

function Start-DesktopRun([object]$Request) {
    # Returns $null when the run never reached Send (the caller then runs headless), @{ Run = ... } once
    # the request runs in the app and is watched (Complete-DesktopRuns reports it when it ends), or
    # @{ Payload = ... } when it was sent but the app's session could not be found.
    $resumeId = [string]$Request.claude_session_id
    if ($resumeId -and $resumeId -cnotmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') { return $null }
    # Without the app, opening its link only makes Windows show a dialog: run headless instead.
    if (-not (Test-DesktopAppInstalled)) { Write-ReceiverLog 'Desktop app not installed; running headless.'; return $null }
    $workDir = ([string]$script:config.working_directory).TrimEnd('\')
    $envName = if ($script:config.desktop_environment -is [string] -and $script:config.desktop_environment) { [string]$script:config.desktop_environment } else { Split-Path -Leaf $workDir }
    $names = $script:uiNames
    $box = $null
    try {
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
        $known = @{}
        foreach ($entry in Get-DesktopSessionEntries) { $known[[string]$entry.pid] = $true }
        $marker = ''
        $renameButton = ''
        if ($resumeId) {
            # Wait while the app's Claude for this session is working (the person may be using it).
            $free = Wait-DesktopCondition { -not (Get-DesktopSessionEntries | Where-Object { $_.sessionId -ceq $resumeId -and $_.status -cne 'idle' }) } 300
            if (-not $free) { Write-ReceiverLog 'Desktop session busy; running headless.'; return $null }
            $link = 'claude://resume?session=' + $resumeId
        } else {
            # A link without text does not switch pages, so open it with a marker for this request:
            # seeing the marker in a box proves that box is on the page this receiver opened.
            $marker = 'Xandurbolte ' + [string]$Request.id
            $link = 'claude://code/new?q=' + [Uri]::EscapeDataString($marker)
        }
        $openedMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $target = $null
        foreach ($attempt in 1, 2) {
            Start-Process -FilePath $link -ErrorAction Stop
            if ($resumeId) {
                # The header of the pane showing a session has a "<title>, rename session" button.
                $title = Wait-DesktopCondition { Find-DesktopSessionTitle $resumeId } 20
                if (-not $title) { Write-ReceiverLog 'Desktop session not found; running headless.'; return $null }
                $renameButton = $title + (-join [char[]]@(0x3001, 0x30BB, 0x30C3, 0x30B7, 0x30E7, 0x30F3, 0x540D, 0x3092, 0x5909, 0x66F4))
            }
            $target = Wait-DesktopCondition { $candidate = Get-DesktopRoot; if ($candidate) { Find-DesktopTarget $candidate $marker $renameButton } } 15
            if ($target) { break }
        }
        if (-not $target) { Write-ReceiverLog 'Desktop message box not found; running headless.'; return $null }
        $root = $target.Pane
        $box = $target.Box
        $box.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue([string]$Request.prompt)
        $want = ConvertTo-ComparableText ([string]$Request.prompt)
        if (-not (Wait-DesktopCondition { (ConvertTo-ComparableText (Get-DesktopValue $box)) -ceq $want } 5)) {
            Clear-DesktopPrompt $box; Write-ReceiverLog 'Desktop prompt mismatch; running headless.'; return $null
        }
        if (-not $resumeId) {
            $environment = $null
            $byType = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
            foreach ($button in $root.FindAll([Windows.Automation.TreeScope]::Descendants, $byType)) {
                if ([string]$button.Current.Name -clike ($names.EnvPrefix + '*')) { $environment = [string]$button.Current.Name }
            }
            if ($environment -cne ($names.EnvPrefix + $envName)) { Clear-DesktopPrompt $box; Write-ReceiverLog 'Desktop environment differs; running headless.'; return $null }
            # The worktree box resets to the person's default on every new page, so turning it off here
            # changes only this session: the request works in the work folder itself, like headless runs.
            $worktree = Find-DesktopElement $root 'CheckBox' $names.Worktree
            if ($worktree) {
                $toggle = $worktree.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
                if ($toggle.Current.ToggleState -eq [Windows.Automation.ToggleState]::On) { $toggle.Toggle() }
                # The page reflects the click a moment later.
                if (-not (Wait-DesktopCondition { $toggle.Current.ToggleState -eq [Windows.Automation.ToggleState]::Off } 3)) {
                    Clear-DesktopPrompt $box; Write-ReceiverLog 'Desktop worktree stays on; running headless.'; return $null
                }
            }
        }
        $send = Find-DesktopElement $root 'Button' $names.Send
        if (-not $send -or -not $send.Current.IsEnabled -or (ConvertTo-ComparableText (Get-DesktopValue $box)) -cne $want) {
            Clear-DesktopPrompt $box; Write-ReceiverLog 'Desktop send not ready; running headless.'; return $null
        }
        $sentMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $send.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    } catch {
        if ($null -ne $box) { Clear-DesktopPrompt $box }
        Write-ReceiverLog 'Desktop run unavailable; running headless.'
        return $null
    }
    Write-ReceiverLog 'Desktop run sent.'

    # From here on the request is running in the app: never fall back, or it would run twice.
    $payload = @{ status = 'failed'; result = ''; claude_session_id = $Request.claude_session_id; error = $null }
    try {
        # The run is watched from a file, so the receiver can take other requests while the person
        # answers a question in the app, and a restarted receiver (update.ps1, reboot) keeps watching.
        # A new request's session is not known yet: the app may take a minute or more to start its
        # Claude, so Update-DesktopRun looks for it (a process that was not running before Send).
        $run = [pscustomobject]@{
            id = [string]$Request.id; session = [string]$resumeId; sent_ms = $sentMs
            last_poll_ms = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); busy_seconds = 0.0
            seen_working = $false; last_active = ''; idle_since_ms = 0; errors = 0
            opened_ms = $openedMs; known_pids = @($known.Keys | ForEach-Object { [string]$_ })
            watch_ms = $(if ($resumeId) { $sentMs } else { 0 })
        }
        Save-DesktopRuns (@(Read-DesktopRuns) + $run)
    } catch {
        $payload.error = 'Lost track of the desktop session.'
        Write-ReceiverLog 'Desktop run finished.'
        return @{ Payload = $payload }
    }
    Write-ReceiverLog 'Desktop run watching.'
    return @{ Run = $run }
}

# --- Watching requests that run in the desktop app ---
# Time the app's Claude may work on one request, not counting waits for the person. Past it the report
# gives up and the hidden console is stopped. There is no limit unless config.json has
# "busy_limit_minutes" (1 or more): a fixed 60 minute limit cut a long build off in the middle (2026-12-03).
function Get-BusyLimitSeconds {
    try { $minutes = $script:config.busy_limit_minutes } catch { return 0 }
    if ($minutes -isnot [int] -and $minutes -isnot [long] -and $minutes -isnot [double]) { return 0 }
    if ($minutes -lt 1) { return 0 }
    return [double]$minutes * 60
}
$script:uuidPattern = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

function Read-DesktopRuns {
    if (-not (Test-Path -LiteralPath $runsPath -PathType Leaf)) { return @() }
    # A failed read throws to the caller, which then changes nothing: an empty list here would be
    # saved back over the runs still being watched.
    $text = [IO.File]::ReadAllText($runsPath)
    try { $runs = @($text | ConvertFrom-Json -ErrorAction Stop) }
    catch {
        # Keep the broken file for inspection instead of watching nothing silently forever.
        try { [IO.File]::Move($runsPath, $runsPath + '.bad-' + [guid]::NewGuid().ToString()) } catch { }
        Write-ReceiverLog 'Desktop runs file unreadable; set aside.'
        return @()
    }
    # An empty session is a new request whose session the app has not started yet.
    return @($runs | Where-Object { $_.id -is [string] -and $_.session -is [string] -and ($_.session -ceq '' -or $_.session -cmatch $script:uuidPattern) })
}

function Save-DesktopRuns([object[]]$Runs) {
    $list = @($Runs | Where-Object { $null -ne $_ })
    $json = if ($list.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $list -Depth 4 -Compress }
    $temporary = $runsPath + '.tmp'
    [IO.File]::WriteAllText($temporary, $json, [Text.UTF8Encoding]::new($false))
    [IO.File]::Move($temporary, $runsPath, $true)
}

function Remove-DesktopRun([string]$Id) {
    try {
        $runs = @(Read-DesktopRuns)
        $left = @($runs | Where-Object { $_.id -cne $Id })
        if ($left.Count -ne $runs.Count) { Save-DesktopRuns $left }
    } catch { }
}

function Get-DesktopRunPayload([object]$Run, [string]$Status) {
    # The finish payload of a run that has ended: the app's Claude is idle again, or its process is gone.
    $payload = @{ status = 'failed'; result = ''; claude_session_id = [string]$Run.session; error = $null }
    $reply = Read-DesktopReply ([string]$Run.session) ([DateTimeOffset]::FromUnixTimeMilliseconds([long]$Run.sent_ms).UtcDateTime)
    $marker = -join ([char[]]@(0x3010, 0x8FD4, 0x4E8B, 0x5F85, 0x3061, 0x3011))
    if ($Status -ceq 'gone' -and [string]$Run.last_active -ceq 'waiting') {
        # The session closed while it waited for the person (the app or the PC restarted): report it as
        # waiting, so a reply from Xandurbolte resumes the same session.
        $note = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('44Ki44OX44Oq44Gu5Lya6Kmx44GM44CB562U44GI44KS5b6F44Gj44Gf44G+44G+6ZaJ44GY44KJ44KM44G+44GX44Gf44CC57aa44GN44Gv44CB44GT44Gu5L6d6aC844G444Gu6L+U5LqL44Gn6YCB44Gj44Gm44GP44Gg44GV44GE44CC'))
        $text = if ($reply) { $reply.TrimEnd() + "`n`n" + $note } else { $note }
        $result = ($text + "`n`n" + $marker).Replace($script:machineSecret, '[redacted]').Replace([string][char]0, '')
        $payload.result = Limit-Text $result 20000
        $payload.status = 'waiting'
    } elseif ($null -eq $reply) {
        $payload.error = 'Claude returned no reply.'
    } else {
        $result = $reply.Replace($script:machineSecret, '[redacted]').Replace([string][char]0, '')
        $payload.result = Limit-Text $result 20000
        $lastLine = ($result.TrimEnd() -split '\r?\n')[-1].Trim()
        $payload.status = if ($lastLine -ceq $marker) { 'waiting' } else { 'done' }
    }
    return $payload
}

function Find-DesktopRunSession([object]$Run, [object[]]$Entries, [string[]]$Taken) {
    # The app's Claude started for a new request: a process that was not running before Send, in the
    # work folder, started after the link was opened, and not the session of another watched run.
    $workDir = ([string]$script:config.working_directory).TrimEnd('\')
    $known = @($Run.known_pids | ForEach-Object { [string]$_ })
    $found = $Entries | Where-Object {
        [string]$_.pid -notin $known -and ([string]$_.cwd).TrimEnd('\') -ieq $workDir `
            -and [long]$_.startedAt -ge [long]$Run.opened_ms - 2000 -and [string]$_.sessionId -cmatch $script:uuidPattern `
            -and [string]$_.sessionId -cnotin $Taken
    } | Select-Object -First 1
    if ($found) { return [string]$found.sessionId }
    return $null
}

function Update-DesktopRun([object]$Run, [object[]]$Entries, [string[]]$Taken = @()) {
    # Looks at a watched run once. Returns $null while it is still going, or its finish payload.
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if (-not $Run.session) {
        $Run.last_poll_ms = $now
        $found = Find-DesktopRunSession $Run $Entries $Taken
        if ($found) {
            $Run.session = $found
            # The 30 s grace for a Claude that has not started working counts from here.
            $Run | Add-Member -NotePropertyName watch_ms -NotePropertyValue $now -Force
            return $null
        }
        if ($now - [long]$Run.opened_ms -lt 600000) { return $null }
        return @{ status = 'failed'; result = ''; claude_session_id = $null; error = 'The desktop app did not start the session.' }
    }
    $state = $Entries | Where-Object { $_.sessionId -ceq $Run.session } | Select-Object -First 1
    $status = if ($state) { [string]$state.status } else { 'gone' }
    # Polls come every second; a longer gap (a headless run in between) is counted as 10 s at most.
    $gap = [Math]::Min(10.0, [Math]::Max(0.0, ($now - [long]$Run.last_poll_ms) / 1000.0))
    $Run.last_poll_ms = $now
    if ($status -cne 'idle' -and $status -cne 'gone') {
        $Run.seen_working = $true; $Run.idle_since_ms = 0; $Run.last_active = $status
        # 'waiting' means the session waits for the person (a question card, a permission prompt).
        # That time is not counted: the answer may come hours later and must still reach Xandurbolte.
        if ($status -cne 'waiting') { $Run.busy_seconds = [double]$Run.busy_seconds + $gap }
        $limit = Get-BusyLimitSeconds
        if ($limit -le 0 -or [double]$Run.busy_seconds -lt $limit) { return $null }
        # The session keeps running in the app; only the report gives up.
        return @{ status = 'failed'; result = ''; claude_session_id = [string]$Run.session; error = ('Claude timed out after {0} minutes.' -f [int][Math]::Round($limit / 60)) }
    }
    $watchedSince = if ($Run.PSObject.Properties['watch_ms'] -and [long]$Run.watch_ms -gt 0) { [long]$Run.watch_ms } else { [long]$Run.sent_ms }
    if (-not $Run.seen_working -and ($now - $watchedSince) -le 30000) { return $null }
    if ([long]$Run.idle_since_ms -eq 0) { $Run.idle_since_ms = $now; return $null }
    if ($now - [long]$Run.idle_since_ms -lt 5000) { return $null }
    return (Get-DesktopRunPayload $Run $status)
}

# --- Running requests in a hidden console with Remote Control (config.json "remote_control": true) ---
# Claude Code runs as an interactive session inside a hidden console, with Remote Control on. The session
# appears in the desktop app's list (and on claude.ai/code) as soon as it starts, and the person can open
# it to watch, while the app's screen is never switched or touched. A headless run (claude -p) cannot use
# Remote Control and never appears there. The receiver watches the session like a request run in the app
# (same files, same limits). Once it has finished, its hidden console is kept open (Update-KeptConsoles),
# so the session stays connected in the app and the person can open it and go on talking to it.

function Get-RemoteRunName([object]$Request) {
    $title = ''
    if ($Request.goal.title -is [string]) { $title = Limit-Text (($Request.goal.title -replace '[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]', '').Trim()) 80 }
    if (-not $title) { $title = 'Claude ' + (Limit-Text ([string]$Request.id) 8) }
    return [string][char]0x3010 + 'Xandurbolte' + [char]0x3011 + $title
}

function Get-ProcessStartStamp([int]$Id) {
    # The process start time as a FILETIME string, to tell a process from a later one given the same ID.
    try { return [string](Get-Process -Id $Id -ErrorAction Stop).StartTime.ToFileTimeUtc() } catch { return '' }
}

function Get-ProcessTree([int]$RootId) {
    # The process and every process under it, deepest first, so they can be stopped from the leaves up.
    $children = @{}
    foreach ($process in @(Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId)) {
        $parent = [int]$process.ParentProcessId
        if (-not $children.ContainsKey($parent)) { $children[$parent] = [Collections.Generic.List[int]]::new() }
        $children[$parent].Add([int]$process.ProcessId)
    }
    $order = [Collections.Generic.List[int]]::new()
    $seen = [Collections.Generic.HashSet[int]]::new()
    $stack = [Collections.Generic.Stack[int]]::new()
    $stack.Push($RootId)
    while ($stack.Count -gt 0) {
        $id = $stack.Pop()
        if (-not $seen.Add($id)) { continue }
        $order.Add($id)
        if ($children.ContainsKey($id)) { foreach ($child in $children[$id]) { if ($child -ne $id) { $stack.Push($child) } } }
    }
    $order.Reverse()
    return $order.ToArray()
}

function Test-RemoteLauncher([object]$Run) {
    $id = [int]$Run.launcher_pid
    return ($id -gt 0 -and (Get-ProcessStartStamp $id) -ceq [string]$Run.launcher_start)
}

function Stop-RemoteRun([object]$Run) {
    # Closes the hidden console and the Claude in it. The session stays in the app's list, shown as not connected.
    # Used when a run failed or timed out, and for kept consoles that were idle too long (Update-KeptConsoles).
    if (-not (Test-RemoteLauncher $Run)) { return }
    foreach ($id in (Get-ProcessTree ([int]$Run.launcher_pid))) {
        try { Stop-Process -Id $id -Force -ErrorAction Stop } catch { }
    }
}

function Start-RemoteRun([object]$Request) {
    # Returns @{ Run = ... } once the hidden console was started (Complete-DesktopRuns watches and reports
    # the run from then on), or $null when it could not be started (the caller then runs headless).
    $resumeId = [string]$Request.claude_session_id
    if ($resumeId -and $resumeId -cnotmatch $script:uuidPattern) { return $null }
    # A reply to a finished session: close its kept console first, so only the new run holds that session.
    if ($resumeId) { try { Close-KeptConsoles $resumeId } catch { } }
    $jobPath = $null
    $launcher = $null
    try {
        $claudePath = [string]$script:config.claude_path
        if ([IO.Path]::GetExtension($claudePath) -notin @('.ps1', '.exe')) { throw 'Unsupported Claude launcher.' }
        $known = @(Get-ClaudeSessionEntries 'cli' | ForEach-Object { [string]$_.pid })
        $arguments = [Collections.Generic.List[string]]::new()
        foreach ($part in @('--permission-mode', 'bypassPermissions')) { $arguments.Add($part) }
        # Same model and effort as a headless run would use (none for requests made before those fields).
        foreach ($part in Get-ModelArguments $Request) { $arguments.Add([string]$part) }
        if ($resumeId) { $arguments.Add('--resume'); $arguments.Add($resumeId) }
        $arguments.Add('--remote-control')
        $arguments.Add((Get-RemoteRunName $Request))
        $arguments.Add('--')
        $arguments.Add([string]$Request.prompt)
        # The prompt goes in a file only this Windows user can read (deleted as soon as it is read), never on
        # a command line, so no quoting can change it and other programs cannot see it.
        $jobPath = Join-Path $ConfigDirectory ('remote-job-' + [guid]::NewGuid().ToString('N') + '.dpapi')
        Write-ProtectedText $jobPath (ConvertTo-Json -InputObject @{ claude = $claudePath; cwd = [string]$script:config.working_directory; args = $arguments.ToArray() } -Depth 4 -Compress)
        $openedMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $launcher = Start-Process -FilePath (Join-Path $PSHOME 'pwsh.exe') -WindowStyle Hidden -PassThru -WorkingDirectory ([string]$script:config.working_directory) `
            -ArgumentList @('-NoProfile', '-NonInteractive', '-File', ('"' + $PSCommandPath + '"'), '-RemoteJob', ('"' + $jobPath + '"'))
        $run = [pscustomobject]@{
            id = [string]$Request.id; kind = 'remote'; session = [string]$resumeId; sent_ms = $openedMs
            last_poll_ms = $openedMs; busy_seconds = 0.0; seen_working = $false; last_active = ''; idle_since_ms = 0; errors = 0
            opened_ms = $openedMs; known_pids = $known; watch_ms = 0
            launcher_pid = [int]$launcher.Id; launcher_start = (Get-ProcessStartStamp $launcher.Id); remote_pid = ''
        }
        Save-DesktopRuns (@(Read-DesktopRuns) + $run)
    } catch {
        # If the hidden console was already started, stop it before the headless fallback, so the same request
        # is never run twice (the console may already have read its job file).
        if ($launcher) {
            try { foreach ($id in (Get-ProcessTree ([int]$launcher.Id))) { try { Stop-Process -Id $id -Force -ErrorAction Stop } catch { } } } catch { }
        }
        if ($jobPath -and (Test-Path -LiteralPath $jobPath)) { try { Remove-Item -LiteralPath $jobPath -Force } catch { } }
        Write-ReceiverLog 'Remote run unavailable; running headless.'
        return $null
    }
    Write-ReceiverLog 'Remote run watching.'
    return @{ Run = $run }
}

function Find-RemoteRunEntry([object]$Run, [object[]]$Entries) {
    # The Claude Code process this run started: a console session that was not running before, in the work
    # folder, started after the launch, and inside the hidden console the receiver opened.
    $workDir = ([string]$script:config.working_directory).TrimEnd('\')
    $known = @($Run.known_pids | ForEach-Object { [string]$_ })
    $candidates = @($Entries | Where-Object {
        [string]$_.pid -notin $known -and ([string]$_.cwd).TrimEnd('\') -ieq $workDir `
            -and [long]$_.startedAt -ge [long]$Run.opened_ms - 2000 -and [string]$_.sessionId -cmatch $script:uuidPattern
    })
    if ($candidates.Count -eq 0) { return $null }
    $tree = @(Get-ProcessTree ([int]$Run.launcher_pid))
    return ($candidates | Where-Object { [int]$_.pid -in $tree } | Select-Object -First 1)
}

function Update-RemoteRun([object]$Run, [object[]]$Entries, [string[]]$Taken) {
    # Looks at a remote run once. Returns $null while it is still going, or its finish payload (after
    # closing its hidden console).
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if (-not [string]$Run.remote_pid) {
        $Run.last_poll_ms = $now
        $alive = Test-RemoteLauncher $Run
        $found = if ($alive) { Find-RemoteRunEntry $Run $Entries } else { $null }
        if ($found) {
            $Run.remote_pid = [string]$found.pid
            $Run.session = [string]$found.sessionId
            # The 30 s grace for a Claude that has not started working counts from here.
            $Run.watch_ms = $now
            return $null
        }
        if ($alive -and $now - [long]$Run.opened_ms -lt 120000) { return $null }
        Stop-RemoteRun $Run
        return @{ status = 'failed'; result = ''; claude_session_id = $(if ($Run.session) { [string]$Run.session } else { $null }); error = 'Claude did not start in the hidden console.' }
    }
    # Only this run's own process counts (the app may hold another process for the same session ID).
    $own = @($Entries | Where-Object { [string]$_.pid -ceq [string]$Run.remote_pid })
    $payload = Update-DesktopRun $Run $own $Taken
    if ($null -ne $payload) {
        # A finished run whose Claude is idle again keeps its hidden console, so the session stays connected
        # in the app (closing it showed the session as not connected). A timed-out run (still working) is stopped.
        $idle = @($own | Where-Object { [string]$_.status -ceq 'idle' }).Count -gt 0
        if ($idle -and (Test-RemoteLauncher $Run)) { Add-KeptConsole $Run } else { Stop-RemoteRun $Run }
    }
    return $payload
}

# --- Keeping the hidden consoles of finished runs open ---
# Closed once the session has been idle for 24 hours, or, beyond 5 consoles, the longest idle first.
# A console the person is using again from the app (not idle) is never closed.
$script:keepIdleMilliseconds = 86400000
$script:keepLimit = 5

function Read-KeptConsoles {
    if (-not (Test-Path -LiteralPath $keptPath -PathType Leaf)) { return @() }
    try { $kept = @([IO.File]::ReadAllText($keptPath) | ConvertFrom-Json -ErrorAction Stop) } catch { return @() }
    return @($kept | Where-Object { $_.session -is [string] -and $_.session -cmatch $script:uuidPattern -and [int]$_.launcher_pid -gt 0 })
}

function Save-KeptConsoles([object[]]$Kept) {
    $list = @($Kept | Where-Object { $null -ne $_ })
    $json = if ($list.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject $list -Depth 4 -Compress }
    $temporary = $keptPath + '.tmp'
    [IO.File]::WriteAllText($temporary, $json, [Text.UTF8Encoding]::new($false))
    [IO.File]::Move($temporary, $keptPath, $true)
}

function Add-KeptConsole([object]$Run) {
    # Never throws: if the list cannot be written, the console is closed as before. Not logged: until the
    # result is saved this may run again every second (Complete-DesktopRuns keeps the log quiet then).
    try {
        $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $entry = [pscustomobject]@{
            session = [string]$Run.session; launcher_pid = [int]$Run.launcher_pid; launcher_start = [string]$Run.launcher_start
            remote_pid = [string]$Run.remote_pid; active_ms = $now
        }
        Save-KeptConsoles (@(Read-KeptConsoles | Where-Object { [int]$_.launcher_pid -ne $entry.launcher_pid }) + $entry)
    } catch { Stop-RemoteRun $Run }
}

function Close-KeptConsoles([string]$Session) {
    # Closes the kept consoles that hold this session.
    $kept = @(Read-KeptConsoles)
    $left = @($kept | Where-Object { [string]$_.session -cne $Session })
    if ($left.Count -eq $kept.Count) { return }
    foreach ($entry in @($kept | Where-Object { [string]$_.session -ceq $Session })) { Stop-RemoteRun $entry }
    Save-KeptConsoles $left
    Write-ReceiverLog 'Kept console closed.'
}

function Update-KeptConsoles {
    # Looks at the kept consoles once a cycle: forgets the ones that ended by themselves, and closes the
    # ones idle too long or beyond the limit. A console whose session file cannot be read this time is
    # left alone (its state is unknown, so it may be working): never closed until it is seen idle.
    $kept = @(Read-KeptConsoles)
    if ($kept.Count -eq 0) { return }
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $entries = @(Get-ClaudeSessionEntries 'cli')
    $alive = [Collections.Generic.List[object]]::new()
    $closed = 0
    foreach ($entry in $kept) {
        $state = $entries | Where-Object { [string]$_.pid -ceq [string]$entry.remote_pid } | Select-Object -First 1
        # The person may have ended the session from the app; its console has closed by itself.
        if (-not (Test-RemoteLauncher $entry)) { continue }
        $idle = $null -ne $state -and [string]$state.status -ceq 'idle'
        if ($null -ne $state -and -not $idle) { $entry.active_ms = $now }
        if ($idle -and $now - [long]$entry.active_ms -ge $script:keepIdleMilliseconds) { Stop-RemoteRun $entry; $closed++; continue }
        $entry | Add-Member -NotePropertyName idle -NotePropertyValue $idle -Force
        $alive.Add($entry)
    }
    foreach ($entry in @($alive | Where-Object { $_.idle } | Sort-Object { [long]$_.active_ms })) {
        if ($alive.Count -le $script:keepLimit) { break }
        Stop-RemoteRun $entry; $closed++
        [void]$alive.Remove($entry)
    }
    $list = @($alive | ForEach-Object { $_.PSObject.Properties.Remove('idle'); $_ })
    Save-KeptConsoles $list
    if ($closed -gt 0) { Write-ReceiverLog 'Kept console closed.' }
}

function Test-FullLogin {
    # True when Claude Code holds a full claude.ai login, which Remote Control needs: a refresh token in its
    # credentials file that has not run out. A long-lived token (CLAUDE_CODE_OAUTH_TOKEN, from claude
    # setup-token) cannot start Remote Control, and it is used before the login when both exist. Only
    # the presence and the end time are read; the tokens themselves are never copied anywhere.
    try {
        $directory = if ($env:CLAUDE_CONFIG_DIR) { $env:CLAUDE_CONFIG_DIR } else { Join-Path $HOME '.claude' }
        $file = Join-Path $directory '.credentials.json'
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $false }
        $oauth = ([IO.File]::ReadAllText($file) | ConvertFrom-Json -ErrorAction Stop).claudeAiOauth
        if ($oauth.refreshToken -isnot [string] -or $oauth.refreshToken.Length -eq 0) { return $false }
        $until = [long]$oauth.refreshTokenExpiresAt
        if ($until -gt 0 -and $until -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { return $false }
        return $true
    } catch { return $false }
}

function Invoke-RemoteJob([string]$Path) {
    # Runs in the hidden console that Start-RemoteRun opened: reads the job, deletes it, and runs Claude
    # Code there (interactive, so Remote Control works; nobody sees this console). Never writes the log,
    # whose last line update.ps1 reads. Returns Claude's exit code.
    $job = Read-ProtectedText $Path | ConvertFrom-Json
    Remove-Item -LiteralPath $Path -Force
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.WorkingDirectory = [string]$job.cwd
    # A PC that runs its headless jobs with a long-lived token keeps it for them; only this hidden run drops
    # it, and only when a full login exists to take over (otherwise Claude starts as it does today, without
    # Remote Control).
    if (Test-FullLogin) { [void]$start.Environment.Remove('CLAUDE_CODE_OAUTH_TOKEN') }
    # Shares this hidden console. ArgumentList quotes each part, so the prompt reaches Claude unchanged.
    $start.UseShellExecute = $false
    $claudePath = [string]$job.claude
    if ([IO.Path]::GetExtension($claudePath) -eq '.ps1') {
        $start.FileName = Join-Path $PSHOME 'pwsh.exe'
        foreach ($part in @('-NoProfile', '-File', $claudePath)) { $start.ArgumentList.Add($part) }
    } elseif ([IO.Path]::GetExtension($claudePath) -eq '.exe') {
        $start.FileName = $claudePath
    } else { return 1 }
    foreach ($part in @($job.args)) { $start.ArgumentList.Add([string]$part) }
    $process = [Diagnostics.Process]::Start($start)
    $process.WaitForExit()
    return $process.ExitCode
}

function Complete-DesktopRuns {
    # Looks at every watched run once and reports the ones that have ended, one result at a time
    # (the outbox holds one). Returns $false only when a result could not be handed to the server.
    $runs = [Collections.Generic.List[object]]::new()
    foreach ($run in @(Read-DesktopRuns)) { $runs.Add($run) }
    if ($runs.Count -eq 0) { return $true }
    if (Test-Path -LiteralPath $outboxPath) { return $false }
    $entries = @(Get-DesktopSessionEntries)
    $consoleEntries = if (@($runs | Where-Object { [string]$_.kind -ceq 'remote' }).Count -gt 0) { @(Get-ClaudeSessionEntries 'cli') } else { @() }
    $ok = $true
    $index = 0
    while ($index -lt $runs.Count) {
        $run = $runs[$index]
        try {
            $taken = @($runs | ForEach-Object { [string]$_.session } | Where-Object { $_ })
            $payload = if ([string]$run.kind -ceq 'remote') { Update-RemoteRun $run $consoleEntries $taken } else { Update-DesktopRun $run $entries $taken }
            $run | Add-Member -NotePropertyName errors -NotePropertyValue 0 -Force
        } catch {
            # A passing failure (the transcript being written, say) is tried again at the next look;
            # only about a minute of failures in a row gives the run up.
            $count = if ($run.PSObject.Properties['errors']) { [int]$run.errors + 1 } else { 1 }
            $run | Add-Member -NotePropertyName errors -NotePropertyValue $count -Force
            $payload = $null
            if ($count -ge 30) { $payload = @{ status = 'failed'; result = ''; claude_session_id = [string]$run.session; error = 'Lost track of the desktop session.' } }
        }
        if ($null -eq $payload) { $index++; continue }
        # Saved before anything is logged: if saving keeps failing, the log stays quiet and the
        # usual claims go on (each cycle reports one 'Cycle failed.').
        Write-ProtectedText $outboxPath (ConvertTo-Json -InputObject @{ id = [string]$run.id; payload = $payload } -Depth 12 -Compress)
        Write-ReceiverLog 'Desktop run finished.'
        $runs.RemoveAt($index)
        Save-DesktopRuns $runs.ToArray()
        Write-ReceiverLog 'Request finished; result saved.'
        if (-not (Send-Outbox)) { $ok = $false; break }
    }
    # Keeps the counted working time and the idle timer of the runs still going.
    Save-DesktopRuns $runs.ToArray()
    return $ok
}

function Wait-NextCycle {
    # Sleeps until 60 s after the last log line (update.ps1 relies on that gap before a claim),
    # looking at the watched desktop runs every second (a short reply may be busy only a moment),
    # so their results go back soon after they end. At least one step, so a cycle that returns at
    # once (a new session still being looked for) does not spin.
    do {
        Start-Sleep -Seconds 1
        if (-not (Test-Path -LiteralPath $outboxPath)) {
            try { [void](Complete-DesktopRuns) } catch { }
        }
    } while (([DateTime]::UtcNow - $script:lastLogAt).TotalSeconds -lt 60)
}

function Send-MachineRequest([string]$Path, [object]$Body) {
    $json = ConvertTo-Json -InputObject $Body -Depth 12 -Compress
    return Invoke-WebRequest -Uri ($script:config.url + $Path) -Method Post `
        -Headers @{ Authorization = 'Bearer ' + $script:machineSecret } `
        -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($json)) `
        -TimeoutSec 45 -MaximumRedirection 0 -SkipHttpErrorCheck
}

function Send-Outbox {
    if (-not (Test-Path -LiteralPath $outboxPath)) { return $true }
    try {
        $saved = Read-ProtectedText $outboxPath | ConvertFrom-Json
        $reply = Send-MachineRequest ('/api/machine/requests/' + [Uri]::EscapeDataString($saved.id) + '/finish') $saved.payload
        if ($reply.StatusCode -eq 204) {
            Remove-Item -LiteralPath $outboxPath -Force
            # A receiver stopped right after saving a desktop result may still list that run.
            Remove-DesktopRun ([string]$saved.id)
            Write-ReceiverLog 'Finish sent.'
            return $true
        }
        # A lost successful response may leave a duplicate finish. A 400/404 is
        # terminal; the server does not add a second comment. Keep the payload
        # in a protected archive for manual inspection without blocking the queue.
        if ($reply.StatusCode -in @(400, 404)) {
            $archivePath = Join-Path $ConfigDirectory ('finish-rejected-' + [guid]::NewGuid().ToString() + '.dpapi')
            [IO.File]::Move($outboxPath, $archivePath)
            Remove-DesktopRun ([string]$saved.id)
            Write-ReceiverLog 'Finish rejected; protected result archived.'
            return $false
        }
        Write-ReceiverLog 'Finish unavailable; will retry.'
    } catch { Write-ReceiverLog 'Finish connection failed; will retry.' }
    return $false
}

function Get-ModelArguments([object]$Request) {
    # The server sends the model chosen for the request (an alias that follows the latest version) and,
    # optionally, the effort (how hard Claude thinks: low, medium, high, xhigh).
    # Requests made before the model / effort fields, or values this receiver does not know, keep the default.
    # Used by both the headless run (Invoke-Claude) and the hidden-console run (Start-RemoteRun).
    $arguments = [Collections.Generic.List[string]]::new()
    $model = $Request.model
    if ($model -is [string] -and $model -cin @('haiku', 'sonnet', 'opus', 'fable')) { $arguments.Add('--model'); $arguments.Add($model) }
    $effort = $Request.effort
    if ($effort -is [string] -and $effort -cin @('low', 'medium', 'high', 'xhigh')) { $arguments.Add('--effort'); $arguments.Add($effort) }
    return $arguments.ToArray()
}

function Invoke-Claude([object]$Request) {
    $payload = @{ status = 'failed'; result = ''; claude_session_id = $Request.claude_session_id; error = $null }
    $process = $null
    try {
        $start = [Diagnostics.ProcessStartInfo]::new()
        $start.WorkingDirectory = $script:config.working_directory
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardInput = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $start.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
        $start.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
        # The child must not inherit the machine credential via environment.
        # ArgumentList avoids shell interpolation of the prompt and session ID.
        $claudePath = [string]$script:config.claude_path
        if ([IO.Path]::GetExtension($claudePath) -eq '.ps1') {
            $start.FileName = Join-Path $PSHOME 'pwsh.exe'
            foreach ($part in @('-NoProfile', '-NonInteractive', '-File', $claudePath)) { $start.ArgumentList.Add($part) }
        } elseif ([IO.Path]::GetExtension($claudePath) -eq '.exe') {
            $start.FileName = $claudePath
        } else { throw 'Unsupported Claude launcher.' }
        foreach ($part in @('-p', '--output-format', 'json', '--permission-mode', 'bypassPermissions')) { $start.ArgumentList.Add($part) }
        foreach ($part in Get-ModelArguments $Request) { $start.ArgumentList.Add([string]$part) }
        if ($Request.claude_session_id) {
            $start.ArgumentList.Add('--resume')
            $start.ArgumentList.Add([string]$Request.claude_session_id)
        }
        if ($Request.goal.title -is [string] -and $Request.goal.title.Length -gt 0) {
            $title = Limit-Text (($Request.goal.title -replace '[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]', '').Trim()) 80
            if ($title) {
                $start.ArgumentList.Add('--name')
                $start.ArgumentList.Add([string][char]0x3010 + 'Xandurbolte' + [char]0x3011 + $title)
            }
        }
        $start.ArgumentList.Add('--')
        $start.ArgumentList.Add([string]$Request.prompt)
        $process = [Diagnostics.Process]::new()
        $process.StartInfo = $start
        [void]$process.Start()
        $process.StandardInput.Close()
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit(3600000)) {
            $process.Kill($true)
            [void]$process.WaitForExit(10000)
            $payload.error = 'Claude timed out after 60 minutes.'
        } else {
            $raw = $stdout.GetAwaiter().GetResult()
            [void]$stderr.GetAwaiter().GetResult()
            $output = ConvertFrom-Json -InputObject $raw -ErrorAction Stop
            if ($output -is [array] -or $output.result -isnot [string] -or $output.is_error -isnot [bool]) { throw 'Invalid Claude JSON.' }
            $result = $output.result.Replace($script:machineSecret, '[redacted]').Replace([string][char]0, '')
            $payload.result = Limit-Text $result 20000
            if ($output.session_id -is [string] -and $output.session_id -cmatch '^[a-zA-Z0-9_-]{1,200}$') {
                $payload.claude_session_id = $output.session_id
            }
            if ($process.ExitCode -ne 0 -or $output.is_error) {
                $payload.error = 'Claude reported an execution error.'
            } elseif (-not $payload.claude_session_id) {
                $payload.error = 'Claude returned no session ID.'
            } else {
                $lastLine = ($result.TrimEnd() -split '\r?\n')[-1].Trim()
                $marker = -join ([char[]]@(0x3010, 0x8FD4, 0x4E8B, 0x5F85, 0x3061, 0x3011))
                $payload.status = if ($lastLine -ceq $marker) { 'waiting' } else { 'done' }
            }
        }
    } catch { $payload.error = 'Claude could not run or returned invalid JSON.' }
    finally {
        if ($null -ne $process) {
            try { if (-not $process.HasExited) { $process.Kill($true) } } catch { }
            $process.Dispose()
        }
    }
    return $payload
}

function Invoke-ReceiverCycle {
    if (-not (Send-Outbox)) { return $false }
    try {
        $loggedAt = $script:lastLogAt
        if (-not (Complete-DesktopRuns)) { return $false }
        # A result just went back: claim only after the usual sleep, as update.ps1 expects after it.
        if ($script:lastLogAt -ne $loggedAt) { return $true }
        # While the app has not started the session of a new request, a second new request could be
        # taken for it; claim again once the first one is known.
        if (@(Read-DesktopRuns | Where-Object { -not $_.session }).Count -gt 0) { return $true }
    } catch { Write-ReceiverLog 'Cycle failed.'; return $false }
    # Not logged on failure: the kept consoles are looked at again next cycle.
    try { Update-KeptConsoles } catch { }
    try {
        $response = Send-MachineRequest '/api/machine/claim' @{}
        if ($response.StatusCode -eq 204) { Write-ReceiverLog 'No request.'; return $true }
        if ($response.StatusCode -ne 200) { Write-ReceiverLog 'Claim rejected.'; return $false }
        $request = ConvertFrom-Json -InputObject $response.Content
        if ($request.id -isnot [string] -or $request.prompt -isnot [string]) { throw 'Invalid claim.' }
        Write-ReceiverLog 'Request started.'
        $payload = $null
        if ($script:config.remote_control -eq $true) {
            # Watched from now on; Complete-DesktopRuns reports it when it ends.
            if ($null -ne (Start-RemoteRun $request)) { return $true }
        } elseif ($script:config.run_in_desktop -eq $true) {
            $started = Start-DesktopRun $request
            # Watched from now on; Complete-DesktopRuns reports it when it ends.
            if ($null -ne $started -and $null -ne $started.Run) { return $true }
            if ($null -ne $started) { $payload = $started.Payload }
        }
        $headless = $null -eq $payload
        if ($headless) { $payload = Invoke-Claude $request }
        Write-ProtectedText $outboxPath (ConvertTo-Json -InputObject @{ id = $request.id; payload = $payload } -Depth 12 -Compress)
        Write-ReceiverLog 'Request finished; result saved.'
        try { $sent = Send-Outbox }
        finally {
            # A request run in the app is already there; only headless runs need importing. Not in the
            # remote-control mode, where the app's screen is never switched (importing opens the session).
            if ($headless -and $payload.claude_session_id -and $script:config.remote_control -ne $true) { Open-InDesktop $payload.claude_session_id }
        }
        return $sent
    } catch { Write-ReceiverLog 'Cycle failed.'; return $false }
}

if ($RemoteJob) {
    # A hidden console opened by Start-RemoteRun: run that one request and end, without the mutex or the loop.
    $code = 1
    try { $code = Invoke-RemoteJob $RemoteJob } catch { }
    exit $code
}

$mutex = $null
$ownsMutex = $false
$exitCode = 0
try {
    if (-not $IsWindows) { throw 'Windows is required.' }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $mutex = [Threading.Mutex]::new($false, ('Local\XandurbolteReceiver-' + $identity))
    try { $ownsMutex = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (-not $ownsMutex) { throw 'Receiver is already running.' }
    $script:config = Get-Content -LiteralPath $configPath -Raw -Encoding utf8 | ConvertFrom-Json
    $uri = [Uri]$script:config.url
    if (-not $uri.IsAbsoluteUri -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or $uri.AbsolutePath -ne '/' `
        -or ($uri.Scheme -ne 'https' -and -not ($uri.Scheme -eq 'http' -and $uri.IsLoopback))) { throw 'Invalid URL.' }
    $script:config.url = $uri.GetLeftPart([UriPartial]::Authority)
    $script:machineSecret = Read-ProtectedText $keyPath
    if ($script:machineSecret -cnotmatch '^xbm_[a-zA-Z0-9_-]{43}$') { throw 'Invalid machine key.' }
    do {
        $ok = Invoke-ReceiverCycle
        if ($Once) {
            # One cycle, plus waiting for the desktop runs to end, so a test run reports its result.
            while ($ok -and @(Read-DesktopRuns).Count -gt 0) { Start-Sleep -Seconds 1; $ok = Complete-DesktopRuns }
            if (-not $ok) { $exitCode = 1 }
            break
        }
        Wait-NextCycle
    } while ($true)
} catch { Write-ReceiverLog 'Receiver stopped; check configuration or running instance.'; $exitCode = 1 }
finally {
    $script:machineSecret = $null
    if ($ownsMutex) { $mutex.ReleaseMutex() }
    if ($null -ne $mutex) { $mutex.Dispose() }
}
exit $exitCode
