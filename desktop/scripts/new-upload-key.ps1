#Requires -Version 7.0

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$signingDirectory = Join-Path $HOME '.xandurbolte-signing'
$keystorePath = Join-Path $signingDirectory 'upload.jks'
$propertiesPath = Join-Path $signingDirectory 'keystore.properties'

if (Test-Path -LiteralPath $keystorePath) {
    Write-Output 'ERROR: upload.jks already exists. No files were changed.'
    exit 1
}
if (Test-Path -LiteralPath $propertiesPath) {
    Write-Output 'ERROR: keystore.properties already exists. No files were changed.'
    exit 1
}

$keytoolPath = $null
if ($env:JAVA_HOME) {
    $keytoolPath = Join-Path $env:JAVA_HOME 'bin/keytool.exe'
}
if (-not $keytoolPath -or -not (Test-Path -LiteralPath $keytoolPath -PathType Leaf)) {
    $keytoolPath = 'C:\Program Files\Android\Android Studio\jbr\bin\keytool.exe'
}
if (-not (Test-Path -LiteralPath $keytoolPath -PathType Leaf)) {
    Write-Output 'ERROR: keytool.exe was not found in JAVA_HOME or Android Studio.'
    exit 1
}

$passwordEnvName = 'XANDURBOLTE_UPLOAD_KEY_PASSWORD_' + [Guid]::NewGuid().ToString('N')
$filesToClean = [System.Collections.Generic.List[string]]::new()

try {
    [System.IO.Directory]::CreateDirectory($signingDirectory) | Out-Null
    $alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
    $password = -join (1..32 | ForEach-Object {
        $alphabet[[System.Security.Cryptography.RandomNumberGenerator]::GetInt32($alphabet.Length)]
    })
    [Environment]::SetEnvironmentVariable($passwordEnvName, $password, 'Process')

    $keytoolArguments = @(
        '-genkeypair', '-keystore', $keystorePath,
        '-storetype', 'PKCS12', '-keyalg', 'RSA', '-keysize', '4096',
        '-validity', '10000', '-alias', 'upload', '-dname', 'CN=Xandurbolte upload',
        '-storepass:env', $passwordEnvName, '-keypass:env', $passwordEnvName
    )
    $filesToClean.Add($keystorePath)
    # Suppress native output so errors cannot expose signing data.
    & $keytoolPath @keytoolArguments *> $null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $keystorePath -PathType Leaf)) {
        throw 'keytool failed to create the upload key.'
    }

    $storeFileValue = [System.IO.Path]::GetFullPath($keystorePath).Replace('\', '/')
    $properties = "storeFile=$storeFileValue`npassword=$password`nkeyAlias=upload`n"
    $filesToClean.Add($propertiesPath)
    [System.IO.File]::WriteAllText($propertiesPath, $properties, [System.Text.UTF8Encoding]::new($false))
} catch {
    foreach ($path in $filesToClean) {
        try {
            if (Test-Path -LiteralPath $path) {
                Remove-Item -LiteralPath $path -Force -ErrorAction Stop
            }
        } catch {
            Write-Output 'ERROR: Could not remove an incomplete signing file.'
        }
    }
    Write-Output 'ERROR: Upload key creation failed. Incomplete files have been removed unless reported above.'
    exit 1
} finally {
    [Environment]::SetEnvironmentVariable($passwordEnvName, $null, 'Process')
    $password = $null
    $properties = $null
}

Write-Output "Created upload key: $keystorePath"
Write-Output "Created signing properties: $propertiesPath"
Write-Output 'The password will not be displayed.'
