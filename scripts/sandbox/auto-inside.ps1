# Windows PowerShell 5.1, inside Windows Sandbox only.
param([int]$Serve = 0)
$ErrorActionPreference = 'Stop'
if ($env:USERNAME -ne 'WDAGUtilityAccount' -or $PSScriptRoot -ne 'C:\xb-in') {
    throw 'Run only via auto-check.ps1 in Windows Sandbox'
}
$out = 'C:\xb-out'
$events = "$out\events.txt"
$ready = "$env:TEMP\listening"
if ($Serve) {
    $listener = New-Object Net.HttpListener
    $listener.Prefixes.Add("http://127.0.0.1:$Serve/")
    $listener.Start()
    [IO.File]::WriteAllText($ready,'ready')
    $sent = $false
    while ($true) {
        $context = $listener.GetContext()
        $res = $context.Response
        try {
            $reader = New-Object IO.StreamReader($context.Request.InputStream)
            $body = $reader.ReadToEnd()
            $reader.Dispose()
            $path = $context.Request.Url.AbsolutePath
            $status = 204
            $reply = ''
            $flag = ''
            switch -CaseSensitive ($path) {
                '/api/machine-connect' {
                    $status = 201
                    $reply = @{secret=('xbm_' + ('B'*43)); ai_key=('xbk_' + ('C'*43))} | ConvertTo-Json -Compress
                }
                '/api/machine/heartbeat' {
                    $status = 200
                    $reply = '{"extended":0}'
                }
                '/api/machine/claim' {
                    if (!$sent) {
                        $sent = $true
                        $status = 200
                        $reply = '{"id":"10000000-0000-4000-8000-000000000001","goal":{"id":"20000000-0000-4000-8000-000000000002","title":"Check"},"machine_name":"Check","model":null,"effort":null,"prompt":"Reply once","signed_request":null,"signed_reply":null,"claude_session_id":null,"check_command":null}'
                    }
                }
                '/api/machine/requests/10000000-0000-4000-8000-000000000001/finish' {
                    $flag = ' mismatch'
                    try {
                        $value = $body | ConvertFrom-Json
                        if ($value.status -ceq 'done' -and $value.result -ceq 'CLEAN_PC_REPLY') { $flag = ' match' }
                    } catch {}
                }
                '/api/machine/unregister' {}
                default { $path = 'unknown'; $status = 404 }
            }
            [IO.File]::AppendAllText($events, "$(Get-Date -Format o) $path$flag" + [Environment]::NewLine)
            $res.StatusCode = $status
            $res.ContentType = 'application/json'
            $bytes = [Text.Encoding]::UTF8.GetBytes($reply)
            $res.ContentLength64 = $bytes.Length
            if ($bytes.Length) { $res.OutputStream.Write($bytes,0,$bytes.Length) }
        } catch {
            $res.Abort()
        } finally { $res.Close() }
    }
}

$deadline = [DateTime]::UtcNow.AddSeconds(285)
$checks = New-Object Collections.ArrayList
function Assert-Check($condition, [string]$message) {
    if (!$condition) { throw $message }
}
function Invoke-Check($name, [scriptblock]$action) {
    try {
        $detail = (& $action) -join ' '
        $ok = $true
    } catch {
        $ok = $false
        $detail = "line $($_.InvocationInfo.ScriptLineNumber) " + $_.Exception.Message
    }
    $detail = $detail -replace 'xb[cmk]_\S+', '[hidden]' -replace '[\r\n]+',' '
    $null = $checks.Add(@{name=$name; ok=$ok; detail=$detail})
}
function Wait-Check([int]$seconds, [scriptblock]$test, $message) {
    $end = [DateTime]::UtcNow.AddSeconds($seconds)
    while ([DateTime]::UtcNow -lt $end -and [DateTime]::UtcNow -lt $deadline) {
        if (& $test) { return }
        Start-Sleep -Milliseconds 300
    }
    throw $message
}
function Invoke-Program($file, $arguments, $seconds = 25, [switch]$Capture) {
    $ms = [Math]::Min(1000.0 * $seconds, ($deadline - [DateTime]::UtcNow).TotalMilliseconds)
    Assert-Check ($ms -gt 0) 'Time budget exhausted'
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $file
    $info.Arguments = $arguments
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $Capture.IsPresent
    $proc = [Diagnostics.Process]::Start($info)
    if ($Capture) { $read = $proc.StandardOutput.ReadToEndAsync() }
    if (!$proc.WaitForExit([int]$ms)) {
        $proc.Kill()
        throw 'Process timeout'
    }
    if (!$Capture) {
        Assert-Check ($proc.ExitCode -eq 0) "Exit $($proc.ExitCode)"
        return
    }
    Assert-Check ($read.Wait(1000)) 'Output timeout'
    $line = ($read.Result.Trim() -split '\r?\n')[-1]
    Assert-Check ($line -cmatch '^RESULT=(OK|NG [a-z0-9-]+)$') 'Missing receiver result'
    return @{code=$proc.ExitCode; line=$line}
}
function Test-Task {
    $service = New-Object -ComObject Schedule.Service
    $service.Connect()
    foreach ($item in $service.GetFolder('\').GetTasks(1)) {
        if ($item.Name -eq 'Xandurbolte Receiver') { return $true }
    }
    return $false
}
function Get-Hits($suffix) {
    if (!(Test-Path $events)) { return 0 }
    # Polling must not deny the listener write access.
    $stream = [IO.File]::Open($events, 'Open', 'Read', 'ReadWrite')
    $reader = New-Object IO.StreamReader($stream)
    try {
        $count = 0
        while ($null -ne ($line = $reader.ReadLine())) {
            if ($line.EndsWith($suffix)) { $count++ }
        }
        return $count
    } finally { $reader.Dispose() }
}
function Test-Rejected($reason) {
    Assert-Check $safeAI 'Cannot exclude preinstalled AI'
    Assert-Check (Test-Path $ready) 'No server'
    $result = Invoke-Program $receiver $setupArgs -Capture
    Assert-Check ($result.code -ne 0 -and $result.line -ceq "RESULT=NG $reason") "Expected $reason, got $($result.line)"
    Assert-Check (!(Test-Path $config) -and !(Test-Task)) 'Left configuration or task'
    Assert-Check (!(Test-Path $events)) 'Server contacted'
    "$reason before contact"
}
function Install-Receiver($file) {
    Assert-Check $safeAI 'Cannot exclude preinstalled AI'
    Assert-Check (Test-Path "$bin\claude.exe") 'Missing fake Claude'
    Assert-Check (Test-Path $ready) 'No server'
    $connect = Get-Hits '/machine-connect'
    $beat = Get-Hits '/heartbeat'
    $result = Invoke-Program $file $setupArgs -Capture
    Assert-Check ($result.code -eq 0 -and $result.line -eq 'RESULT=OK') "Setup $($result.line)"
    Assert-Check (Test-Task) 'Task missing'
    $settings = Get-Content "$config\config.json" -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-Check ($settings.url -eq $url) 'Wrong URL'
    $key = [IO.File]::ReadAllText("$config\key.dpapi")
    Assert-Check ($key.Length -gt 0 -and $key -notmatch 'xbm_') 'Empty or plaintext key'
    Assert-Check ((Get-Hits '/machine-connect') -gt $connect -and (Get-Hits '/heartbeat') -gt $beat) 'Missing connect or heartbeat'
    'Task, URL, protected key, connect and heartbeat'
}
function Remove-Receiver($file) {
    $before = Get-Hits '/unregister'
    $result = Invoke-Program $file '--uninstall --remove-config' -Capture
    Assert-Check ($result.code -eq 0 -and $result.line -eq 'RESULT=OK') "Uninstall $($result.line)"
    Assert-Check (!(Test-Task) -and !(Test-Path "$config\config.json") -and !(Test-Path "$config\key.dpapi")) 'Task or configuration remains'
    Assert-Check (!(Get-Process 'xandurbolte-receiver*' -ErrorAction SilentlyContinue)) 'Receiver running'
    Assert-Check ((Get-Hits '/unregister') -gt $before) 'No unregister'
    'Unregistered and removed'
}
function Get-Screen {
    $bounds = [Windows.Forms.Screen]::PrimaryScreen.Bounds
    $image = New-Object Drawing.Bitmap($bounds.Width,$bounds.Height)
    $graphics = [Drawing.Graphics]::FromImage($image)
    try { $graphics.CopyFromScreen($bounds.Location,[Drawing.Point]::Empty,$bounds.Size) }
    finally { $graphics.Dispose() }
    return $image
}
# A process with a window title is not yet a window on the screen, and a window can stay
# white. Look only at the page: below the title bar and above the taskbar. Compare it with
# the picture taken before the start, and count colors (a white page has one, text adds many).
function Measure-Window($handle, $before, $now) {
    $r = New-Object XbWindow+Rect
    if (![XbWindow]::IsWindowVisible($handle) -or [XbWindow]::IsIconic($handle) -or
        ![XbWindow]::GetWindowRect($handle,[ref]$r)) { return $null }
    $area = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $left = [Math]::Max($area.Left,$r.Left + 12); $top = [Math]::Max($area.Top,$r.Top) + 48
    $width = [Math]::Min($area.Right,$r.Right - 12) - $left
    $height = [Math]::Min($area.Bottom,$r.Bottom - 12) - $top
    if ($width -lt 300 -or $height -lt 200) { return $null }
    $changed = 0; $total = 0; $colors = @{}
    for ($y = $top; $y -lt $top + $height; $y += 4) {
        for ($x = $left; $x -lt $left + $width; $x += 4) {
            $color = $now.GetPixel($x,$y).ToArgb()
            $total++
            $colors[$color] = 1
            if ($color -ne $before.GetPixel($x,$y).ToArgb()) { $changed++ }
        }
    }
    return @{size="${width}x$height"; changed=[int](100 * $changed / $total); colors=$colors.Count}
}
function Get-Registration {
    Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' |
        Where-Object { $_.DisplayName -match 'Xandurbolte|Yuirelay' }
}
$config = "$env:LOCALAPPDATA\xandurbolte-receiver"
$appDir = "$env:LOCALAPPDATA\Xandurbolte"
$bin = "$env:USERPROFILE\.local\bin"
$receiver = "$PSScriptRoot\xandurbolte-receiver-x64.exe"
$port = Get-Random -Minimum 20000 -Maximum 48000
$url = "http://127.0.0.1:$port"
$setupArgs = "--setup --name Check --server $url --code xbc_" + ('A'*43)

Invoke-Check clean {
    $found = @('claude','codex','pwsh','node','git' | Where-Object {
        (Get-Command $_ -ErrorAction SilentlyContinue) -or (Test-Path "$bin\$_.exe")
    })
    $script:safeAI = $found -notcontains 'claude' -and $found -notcontains 'codex'
    Assert-Check (!$found.Count) "Already installed: $($found -join ', ')"
    'No AI, pwsh, node or git'
}
Invoke-Check desktop-install {
    $version = (Get-Content "$PSScriptRoot\latest.json" -Raw -Encoding UTF8 | ConvertFrom-Json).version
    $installer = "$env:TEMP\Xandurbolte_x64-setup.exe"
    Copy-Item "$PSScriptRoot\Xandurbolte_x64-setup.exe" $installer
    Invoke-Program $installer '/S' 60
    Assert-Check ((Get-Registration).DisplayVersion -eq $version) 'Uninstall version mismatch'
    "DisplayVersion=$version"
}
Invoke-Check desktop-open {
    Add-Type -AssemblyName System.Windows.Forms,System.Drawing
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class XbWindow {
    public struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect r);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
}
"@
    $app = Get-ChildItem $appDir -Filter '*.exe' -File |
        Where-Object { $_.Name -notmatch 'uninstall|receiver' } | Select-Object -First 1
    $script:appPath = $app.FullName
    $before = Get-Screen
    $process = Start-Process -FilePath $app.FullName -PassThru
    $script:photo = $null
    $script:seen = $null
    try {
        Wait-Check 40 {
            $process.Refresh()
            $title = $process.MainWindowTitle.Trim()
            if (!$title -or $title -eq 'Error' -or !(Get-Process msedgewebview2 -ErrorAction SilentlyContinue)) { return $false }
            $null = [XbWindow]::SetForegroundWindow($process.MainWindowHandle)
            if ($script:photo) { $script:photo.Dispose() }
            $script:photo = Get-Screen
            $script:seen = Measure-Window $process.MainWindowHandle $before $script:photo
            $script:seen -and $script:seen.changed -ge 60 -and $script:seen.colors -ge 20
        } 'The page was not drawn (see desktop.png)'
        "Page $($seen.size) drawn, changed=$($seen.changed)% colors=$($seen.colors), desktop.png"
    } finally {
        # Keep the picture on failure too: it shows what was on the screen.
        if (!$script:photo) { $script:photo = Get-Screen }
        $script:photo.Save("$out\desktop.png",[Drawing.Imaging.ImageFormat]::Png)
        $script:photo.Dispose()
        $before.Dispose()
        if (!$process.HasExited) {
            $null = $process.CloseMainWindow()
            if (!$process.WaitForExit(2000)) { $process.Kill(); $null = $process.WaitForExit(2000) }
        }
    }
}
Invoke-Check receiver-no-ai {
    $script:server = Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -Serve $port" -WindowStyle Hidden -PassThru
    Wait-Check 10 { Test-Path $ready } 'Listener not ready'
    Test-Rejected 'no-claude'
}
Invoke-Check receiver-not-logged-in {
    Assert-Check $safeAI 'Cannot exclude preinstalled AI'
    $null = New-Item -ItemType Directory -Force -Path $bin
    $source = @'
using System;
using System.IO;
class Fake {
    static int Main(string[] args) {
        if (args.Length < 2) return 2;
        switch (args[0] + " " + args[1]) {
            case "auth status":
                return File.Exists(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "logged-in")) ? 0 : 1;
            case "mcp get": return 1;
            case "mcp add":
            case "mcp remove": return 0;
            case "-p --output-format":
                if (args.Length < 3 || args[2] != "json") return 2;
                Console.WriteLine(@"{""result"":""CLEAN_PC_REPLY"",""is_error"":false,""session_id"":""30000000-0000-4000-8000-000000000003""}");
                return 0;
            default: return 2;
        }
    }
}
'@
    [IO.File]::WriteAllText("$bin\fake.cs",$source)
    Invoke-Program "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" "/nologo /out:$bin\claude.exe $bin\fake.cs"
    Test-Rejected 'claude-not-logged-in'
}
Invoke-Check receiver-setup {
    [IO.File]::WriteAllText("$bin\logged-in",'yes')
    Install-Receiver $receiver
}
Invoke-Check receiver-round-trip {
    Wait-Check 100 { (Get-Hits '/claim') -gt 0 -and (Get-Hits '/finish match') -gt 0 } 'No claim or matching finish'
    'One reply matched'
}
Invoke-Check receiver-uninstall { Remove-Receiver $receiver }
Invoke-Check bundled-receiver {
    $bundled = Get-ChildItem $appDir -Filter 'xandurbolte-receiver*.exe' -File | Select-Object -First 1
    Assert-Check $bundled 'No bundled receiver'
    try { Install-Receiver $bundled.FullName }
    finally { Remove-Receiver $bundled.FullName }
}
Invoke-Check desktop-uninstall {
    Invoke-Program "$appDir\uninstall.exe" '/S'
    Wait-Check 20 { $appPath -and !(Test-Path $appPath) -and !(Get-Registration) } 'App or registration remains'
    'App and registration removed'
}
if ($server -and !$server.HasExited) { $server.Kill() }
$report = @{
    environment = @{os=[Environment]::OSVersion.VersionString; powershell=$PSVersionTable.PSVersion.ToString(); time=(Get-Date -Format o)}
    checks = $checks.ToArray()
}
$report | ConvertTo-Json -Depth 5 | Set-Content "$out\result.tmp" -Encoding UTF8
[IO.File]::Move("$out\result.tmp","$out\result.json")
