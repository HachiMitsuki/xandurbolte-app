#Requires -Version 7.0
# Legacy version. Do not install. It bypasses permission prompts and does not verify request signatures.
# Use the new receiver in receiver-rs/ instead.
[CmdletBinding()]
param([switch]$RemoveConfig)

$ErrorActionPreference = 'Stop'
try {
    $task = Get-ScheduledTask -TaskName 'Xandurbolte Receiver' -ErrorAction SilentlyContinue
    if ($null -ne $task) {
        Stop-ScheduledTask -TaskName 'Xandurbolte Receiver' -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName 'Xandurbolte Receiver' -Confirm:$false
    }
    if ($RemoveConfig) {
        $directory = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'xandurbolte-receiver'))
        $expectedParent = [IO.Path]::GetFullPath($env:LOCALAPPDATA).TrimEnd('\')
        if ([IO.Path]::GetDirectoryName($directory) -ne $expectedParent) { throw 'Invalid configuration path.' }
        # Delete only known files directly inside the verified directory.
        foreach ($name in @('config.json', 'key.dpapi', 'finish.dpapi', 'finish.dpapi.tmp', 'desktop-runs.json', 'desktop-runs.json.tmp', 'remote-kept.json', 'remote-kept.json.tmp')) {
            $targetPath = Join-Path $directory $name
            if (Test-Path -LiteralPath $targetPath) { Remove-Item -LiteralPath $targetPath -Force }
        }
        if (Test-Path -LiteralPath $directory) {
            foreach ($pattern in @('finish-rejected-*.dpapi', 'desktop-runs.json.bad-*', 'remote-job-*.dpapi')) {
                Get-ChildItem -LiteralPath $directory -Filter $pattern -File | ForEach-Object {
                    Remove-Item -LiteralPath $_.FullName -Force
                }
            }
        }
    }
    Write-Output 'Receiver removed.'
} catch { Write-Output 'Removal failed. Check task permissions and running instances.'; exit 1 }
