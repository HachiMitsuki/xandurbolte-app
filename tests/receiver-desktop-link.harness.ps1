#Requires -Version 7.0
# Test harness for the desktop-app check of receiver/xandurbolte-receiver.ps1 (run by
# tests/receiver-desktop-link.test.ts; ASCII only on purpose).
#
# It takes three functions out of the real receiver script through its syntax tree (the script itself is not
# run, so nothing is claimed and no task is touched) and checks them. Throwaway link types are written to
# HKCU\Software\Classes\xandurbolte-test-* and removed at the end. Nothing is opened: Start-Process is faked
# where Open-InDesktop would call it.
#
# Prints one line:  RESULT_JSON={"skipped":false,"checks":[{"name":...,"ok":...,"detail":...}]}
[CmdletBinding()]
param(
    [string]$ReceiverScript = (Join-Path $PSScriptRoot '..\receiver\xandurbolte-receiver.ps1'),
    [string]$UpdateScript = (Join-Path $PSScriptRoot '..\receiver\update.ps1')
)

$ErrorActionPreference = 'Stop'
$checks = [Collections.Generic.List[object]]::new()

function Add-Check([string]$Name, [bool]$Ok, [string]$Detail = '') {
    $checks.Add([pscustomobject]@{ name = $Name; ok = $Ok; detail = $Detail })
}

function Write-Result([bool]$Skipped = $false) {
    $result = [pscustomobject]@{ skipped = $Skipped; checks = @($checks) }
    Write-Output ('RESULT_JSON=' + (ConvertTo-Json -InputObject $result -Compress -Depth 5))
}

if (-not $IsWindows) { Write-Result $true; return }

# ---- take the functions out of the real receiver ----
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path -LiteralPath $ReceiverScript).Path, [ref]$tokens, [ref]$errors)
foreach ($name in 'Get-CommandProgram', 'Test-DesktopAppInstalled', 'Open-InDesktop') {
    $found = @($ast.FindAll({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $name }, $true))
    if ($found.Count -ne 1) {
        Add-Check "the receiver defines $name once" $false ('found ' + $found.Count)
        Write-Result
        return
    }
    . ([scriptblock]::Create($found[0].Extent.Text))
}

# ---- 1. the program part of an "open" command ----
$cases = @(
    @('"C:\Users\a\AppData\Local\AnthropicClaude\claude.exe" "%1"', 'C:\Users\a\AppData\Local\AnthropicClaude\claude.exe'),
    @('  "%LOCALAPPDATA%\AnthropicClaude\claude.exe" "%1"', (Join-Path $env:LOCALAPPDATA 'AnthropicClaude\claude.exe')),
    @('C:\Program Files\Claude\Claude.EXE --protocol "%1"', 'C:\Program Files\Claude\Claude.EXE'),
    @('\\server\share\claude.exe "%1"', '\\server\share\claude.exe'),
    @('claude.exe "%1"', $null),
    @('rundll32 url.dll,FileProtocolHandler %1', $null),
    @('"%XB_NOT_SET_FOR_TEST%\claude.exe" "%1"', $null),
    @('', $null)
)
foreach ($case in $cases) {
    $got = Get-CommandProgram $case[0]
    Add-Check ('program of [' + $case[0] + ']') ($got -ceq $case[1]) ('got [' + $got + '] want [' + $case[1] + ']')
}

# ---- 2. link types that are there, missing, or left behind without their program ----
Add-Check 'https has a program (Edge is on every Windows)' ((Test-DesktopAppInstalled 'https') -eq $true)
Add-Check 'an unknown link type has none' ((Test-DesktopAppInstalled 'xandurbolte-no-such-scheme-test') -eq $false)

$made = [Collections.Generic.List[string]]::new()
function New-TempScheme([string]$Command) {
    $scheme = 'xandurbolte-test-' + [guid]::NewGuid().ToString('N')
    $key = 'HKCU:\Software\Classes\' + $scheme
    $made.Add($key)
    New-Item -Path ($key + '\shell\open\command') -Force | Out-Null
    Set-ItemProperty -LiteralPath $key -Name '(default)' -Value ('URL:' + $scheme)
    Set-ItemProperty -LiteralPath $key -Name 'URL Protocol' -Value ''
    Set-ItemProperty -LiteralPath ($key + '\shell\open\command') -Name '(default)' -Value $Command
    return $scheme
}
try {
    $gone = New-TempScheme '"C:\xandurbolte-missing-dir\missing-app.exe" "%1"'
    Add-Check 'a link left behind without its program counts as no app' ((Test-DesktopAppInstalled $gone) -eq $false)
    $present = New-TempScheme ('"' + (Join-Path $env:SystemRoot 'System32\cmd.exe') + '" /c exit "%1"')
    Add-Check 'a link whose program exists counts as an app' ((Test-DesktopAppInstalled $present) -eq $true)
} finally {
    foreach ($key in $made) { Remove-Item -LiteralPath $key -Recurse -Force -ErrorAction SilentlyContinue }
}
Add-Check 'the throwaway link types are removed' (@($made | Where-Object { Test-Path -LiteralPath $_ }).Count -eq 0)

# ---- 3. Open-InDesktop opens nothing without the app (Start-Process and the log are faked) ----
$script:config = [pscustomobject]@{ open_in_desktop = $true }
$script:started = [Collections.Generic.List[string]]::new()
$script:logged = [Collections.Generic.List[string]]::new()
$script:installed = $false
function Test-DesktopAppInstalled([string]$Scheme = 'claude') { return $script:installed }
function Start-Process { param([string]$FilePath, $ErrorAction) $script:started.Add($FilePath) }
function Write-ReceiverLog([string]$Message) { $script:logged.Add($Message) }
$session = '01234567-89ab-cdef-0123-456789abcdef'

Open-InDesktop $session
Add-Check 'without the app nothing is opened' ($script:started.Count -eq 0) ('opened: ' + ($script:started -join ', '))
Add-Check 'without the app the log says so' (($script:logged -join '|') -ceq 'Desktop app not installed; not opened.') ($script:logged -join '|')

$script:installed = $true
$script:logged.Clear()
Open-InDesktop $session
Add-Check 'with the app the session is opened' (($script:started -join '|') -ceq ('claude://resume?session=' + $session)) ($script:started -join '|')
Add-Check 'with the app the log says opened' (($script:logged -join '|') -ceq 'Opened in desktop app.') ($script:logged -join '|')

# ---- 4. the update tool treats the new last line as idle (it waits for idle lines before a swap) ----
$updateText = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $UpdateScript).Path)
Add-Check 'update.ps1 lists the new log line as idle' ($updateText.Contains("'Desktop app not installed; not opened.'"))

Write-Result
