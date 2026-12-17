#Requires -Version 7.0
# Sets up a trial folder for the Rust receiver, separate from the receiver in production.
# - Registers a NEW machine in Xandurbolte (its own machine key), so the trial never claims the
#   requests of the production receiver: the server hands each request to one machine only.
# - Writes key.dpapi (DPAPI, this Windows user only) and config.json into the trial folder.
# - Does NOT register a scheduled task, and never touches %LOCALAPPDATA%\xandurbolte-receiver.
# The machine key never appears on screen, in arguments or in logs (same way as receiver/install.ps1).
[CmdletBinding()]
param(
    [string]$TrialDirectory = (Join-Path $env:LOCALAPPDATA 'xandurbolte-receiver-rs-trial'),
    [string]$MachineName = ($env:COMPUTERNAME + '-rust-trial'),
    [string]$Url = 'https://xandurbolte.pages.dev',
    [string]$WorkingDirectory = (Get-Location).Path,
    [switch]$RemoteControl
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$result = 'NG'
$secure = $null
$plain = $null
try {
    if (-not $IsWindows) { throw 'Windows is required.' }
    $production = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'xandurbolte-receiver')).TrimEnd('\')
    $directory = [IO.Path]::GetFullPath($TrialDirectory).TrimEnd('\')
    if ($directory -ieq $production) { throw 'Use a folder other than the production receiver folder.' }
    $uri = [Uri]$Url
    if (-not $uri.IsAbsoluteUri -or $uri.UserInfo -or $uri.Query -or $uri.Fragment -or $uri.AbsolutePath -ne '/' `
        -or ($uri.Scheme -ne 'https' -and -not ($uri.Scheme -eq 'http' -and $uri.IsLoopback))) { throw 'Use an HTTPS origin or local HTTP origin.' }
    $workPath = (Resolve-Path -LiteralPath $WorkingDirectory).ProviderPath
    if (-not (Test-Path -LiteralPath $workPath -PathType Container)) { throw 'Invalid working directory.' }
    $claude = Get-Command claude -CommandType Application,ExternalScript -ErrorAction Stop | Select-Object -First 1
    $claudePath = $claude.Source
    if ([IO.Path]::GetExtension($claudePath) -eq '.cmd') {
        $shim = [IO.Path]::ChangeExtension($claudePath, '.ps1')
        if (-not (Test-Path -LiteralPath $shim)) { throw 'Use the Claude native executable or PowerShell launcher.' }
        $claudePath = $shim
    }
    if ([IO.Path]::GetExtension($claudePath) -notin @('.exe', '.ps1')) { throw 'Unsupported Claude launcher.' }
    $configPath = Join-Path $directory 'config.json'
    $keyPath = Join-Path $directory 'key.dpapi'
    if ((Test-Path -LiteralPath $configPath) -or (Test-Path -LiteralPath $keyPath)) { throw 'The trial folder is already set up.' }
    try {
        try {
            $aiConfig = ConvertFrom-Json -AsHashtable -InputObject ([IO.File]::ReadAllText((Join-Path $env:USERPROFILE '.claude.json')))
            $authorization = $aiConfig['mcpServers']['xandurbolte']['headers']['Authorization']
        } catch { throw 'Invalid AI key.' }
        if ($authorization -isnot [string] -or $authorization.Length -ne 54 `
            -or $authorization -cnotmatch '^Bearer xbk_[A-Za-z0-9_-]{43}$') { throw 'Invalid AI key.' }
        $body = ConvertTo-Json -InputObject @{
            jsonrpc = '2.0'; id = 1; method = 'tools/call'
            params = @{ name = 'register_machine'; arguments = @{ name = $MachineName } }
        } -Depth 4 -Compress
        # Never follow redirects, retry registration, or emit HTTP diagnostics.
        $response = Invoke-WebRequest -Uri ($uri.GetLeftPart([UriPartial]::Authority) + '/mcp') -Method Post `
            -Headers @{ Authorization = $authorization } -ContentType 'application/json; charset=utf-8' `
            -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 45 -MaximumRedirection 0 -MaximumRetryCount 0 `
            -SkipHttpErrorCheck -Verbose:$false -Debug:$false
        if ($response.StatusCode -ne 200) { throw 'Registration failed.' }
        $reply = ConvertFrom-Json -InputObject $response.Content
        if ($reply.jsonrpc -cne '2.0' -or $reply.id -ne 1 -or $reply.error -or $reply.result.isError `
            -or $reply.result.content.Count -ne 1 -or $reply.result.content[0].type -cne 'text') { throw 'Invalid registration response.' }
        $registered = ConvertFrom-Json -InputObject $reply.result.content[0].text
        if ($registered.secret -isnot [string] -or $registered.secret.Length -ne 47 `
            -or $registered.secret -cnotmatch '^xbm_[A-Za-z0-9_-]{43}$') { throw 'Invalid machine key format.' }
        $plain = $registered.secret
        $secure = ConvertTo-SecureString $plain -AsPlainText -Force
    } finally {
        $aiConfig = $null; $authorization = $null; $response = $null; $reply = $null; $registered = $null
    }
    $plain = $null
    [void](New-Item -ItemType Directory -Path $directory -Force)
    [IO.File]::WriteAllText($keyPath, (ConvertFrom-SecureString $secure), [Text.UTF8Encoding]::new($false))
    $config = [ordered]@{
        url = $uri.GetLeftPart([UriPartial]::Authority); working_directory = $workPath; claude_path = $claudePath
        remote_control = [bool]$RemoteControl; in_app = $false
    }
    [IO.File]::WriteAllText($configPath, (ConvertTo-Json $config), [Text.UTF8Encoding]::new($false))
    $result = 'OK'
} catch { Write-Host ('Trial setup failed: ' + $_.Exception.Message) }
finally { $plain = $null; if ($null -ne $secure) { $secure.Dispose() } }
Write-Output ('RESULT=' + $result)
if ($result -eq 'NG') { exit 1 }
