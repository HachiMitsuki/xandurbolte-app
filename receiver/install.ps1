#Requires -Version 7.0
# Legacy version. Do not install. It bypasses permission prompts and does not verify request signatures.
# Use the new receiver in receiver-rs/ instead.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Url,
    [string]$WorkingDirectory = (Get-Location).Path,
    [switch]$RegisterWithAiKey,
    [string]$MachineName = $env:COMPUTERNAME
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$result = 'NG'
$secure = $null
$plain = $null
try {
    if (-not $IsWindows) { throw 'Windows is required.' }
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
    $directory = Join-Path $env:LOCALAPPDATA 'xandurbolte-receiver'
    $configPath = Join-Path $directory 'config.json'
    $keyPath = Join-Path $directory 'key.dpapi'
    if ((Test-Path -LiteralPath $configPath) -or (Test-Path -LiteralPath $keyPath)) { throw 'Existing installation. Uninstall with -RemoveConfig before replacing it.' }
    if ($RegisterWithAiKey) {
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
    } else {
        $secure = Read-Host 'Paste machine key' -AsSecureString
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    }
    if ($plain -cnotmatch '^xbm_[a-zA-Z0-9_-]{43}$') { throw 'Invalid machine key format.' }
    $plain = $null
    [void](New-Item -ItemType Directory -Path $directory -Force)
    [IO.File]::WriteAllText($keyPath, (ConvertFrom-SecureString $secure), [Text.UTF8Encoding]::new($false))
    $config = @{ url = $uri.GetLeftPart([UriPartial]::Authority); working_directory = $workPath; claude_path = $claudePath }
    [IO.File]::WriteAllText($configPath, (ConvertTo-Json $config), [Text.UTF8Encoding]::new($false))
    $receiverPath = Join-Path $directory 'xandurbolte-receiver.ps1'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'xandurbolte-receiver.ps1') -Destination $receiverPath -Force
    $pwshPath = Join-Path $PSHOME 'pwsh.exe'
    $action = New-ScheduledTaskAction -Execute $pwshPath -Argument ('-NoProfile -NonInteractive -WindowStyle Hidden -File "' + $receiverPath + '"') -WorkingDirectory $workPath
    $account = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $account
    $principal = New-ScheduledTaskPrincipal -UserId $account -LogonType Interactive -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName 'Xandurbolte Receiver' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -ErrorAction Stop | Out-Null
    # Probe and finish one queued request if present. No key appears in arguments.
    & $pwshPath -NoProfile -NonInteractive -WindowStyle Hidden -File $receiverPath -Once
    if ($LASTEXITCODE -eq 0) {
        Start-ScheduledTask -TaskName 'Xandurbolte Receiver'
        $result = 'OK'
    }
} catch { Write-Host 'Setup failed. Check URL, folder, Claude, existing setup and task permissions.' }
finally { $plain = $null; if ($null -ne $secure) { $secure.Dispose() } }
Write-Output ('RESULT=' + $result)
if ($result -eq 'NG') { exit 1 }
