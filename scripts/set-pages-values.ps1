#requires -Version 7.0
# 本番の置き場（Cloudflare Pages）に、秘密の値を本人が貼って入れるための台本（2026-12-22）。
#
#   pwsh -NoProfile -File scripts\set-pages-values.ps1          「Grok に聞く」と「更新」ボタンの 3 つ
#   pwsh -NoProfile -File scripts\set-pages-values.ps1 -Line    DAI の LINE の知らせの 2 つ（合言葉は自動で作る）
#
# なぜ要るか: Cloudflare に入れた秘密の値は、あとから読み出せない。置き場を足したときは、もとの画面から入れ直すしかない。
# 貼った値は伏せ字で受け取り、形と、使えるかだけを確かめて Cloudflare に渡す。画面・ファイル・記録には値を書かない
# （例外: -Line の合言葉は、LINE の AI の側にも同じ物を入れるので、~/.xandurbolte-signing に控えを置く）。
# 値は出し直すまで効かないので、最後に「今の版をもう一度公開」まで行う。
param(
    [string]$Project = 'yuirelay',
    [switch]$Line,
    [switch]$DryRun
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

# 作業用コピー（.wt）でも動くよう、親のフォルダをさかのぼって探す。
function Find-Wrangler {
    $dir = $PSScriptRoot
    while ($dir) {
        $path = Join-Path $dir 'node_modules/wrangler/bin/wrangler.js'
        if (Test-Path -LiteralPath $path) { return $path }
        $dir = Split-Path $dir -Parent
    }
    throw 'wrangler（Cloudflare に出す道具）が見つかりません。'
}

# 値の形を見る。問題があれば短い文、なければ $null を返す。
function Test-ValueShape([string]$Name, [string]$Value) {
    if ($Value -match '\s') { return '空白か改行が混ざっています。' }
    switch ($Name) {
        'GROKBOT_WEBHOOK_URL' { if ($Value -notmatch '^https://[^/]+/.+') { return 'https:// で始まる住所ではありません。' } }
        'GROKBOT_WEBHOOK_KEY' { if ($Value.Length -lt 16 -or $Value -match '^https?:') { return 'キーではなさそうです（短すぎるか、住所です）。' } }
        'UPDATE_GITHUB_TOKEN' { if ($Value -notmatch '^github_pat_[A-Za-z0-9_]{40,}$') { return 'github_pat_ で始まる鍵ではありません。' } }
        'LINE_DAI_CHANNEL_ACCESS_TOKEN' { if ($Value.Length -lt 100) { return 'チャネルアクセストークンではなさそうです（短すぎます）。' } }
        'LINE_NOTIFY_TO_USER_ID' { if ($Value -notmatch '^U[0-9a-f]{32}$') { return 'U で始まる 33 文字の ID ではありません。' } }
    }
    return $null
}

# 使えるかを、読むだけの呼び出しで確かめる。だめなら短い文、よければ $null。
function Test-ValueWorks([string]$Name, [string]$Value) {
    switch ($Name) {
        'UPDATE_GITHUB_TOKEN' {
            $r = Invoke-WebRequest -Uri 'https://api.github.com/repos/Xandurbolte/xandurbolte-app' -Headers @{ Authorization = "Bearer $Value"; Accept = 'application/vnd.github+json' } -SkipHttpErrorCheck -TimeoutSec 20
            if ($r.StatusCode -ne 200) { return "GitHub が受け付けませんでした（$($r.StatusCode)）。" }
            if (-not ($r.Content | ConvertFrom-Json).permissions.push) { return 'この鍵では写しに書き込めません（Contents を Read and write に）。' }
        }
        'LINE_DAI_CHANNEL_ACCESS_TOKEN' {
            $r = Invoke-WebRequest -Uri 'https://api.line.me/v2/bot/info' -Headers @{ Authorization = "Bearer $Value" } -SkipHttpErrorCheck -TimeoutSec 20
            if ($r.StatusCode -ne 200) { return "LINE が受け付けませんでした（$($r.StatusCode)）。" }
        }
    }
    return $null
}

function Read-Value([string]$Name, [string]$Guide) {
    Write-Host ''
    Write-Host $Guide -ForegroundColor Cyan
    while ($true) {
        $value = (Read-Host -Prompt '  貼って Enter（入れないなら、そのまま Enter）' -MaskInput).Trim()
        if (-not $value) { Write-Host '  → 飛ばしました'; return $null }
        $problem = (Test-ValueShape $Name $value) ?? (Test-ValueWorks $Name $value)
        if (-not $problem) { Write-Host "  → 受け取りました（$($value.Length) 文字）" -ForegroundColor Green; return $value }
        Write-Host "  → $problem もう一度貼ってください。" -ForegroundColor Yellow
    }
}

function Set-PagesSecret([string]$Name, [string]$Value) {
    if ($DryRun) { Write-Host "（試し）$Name を入れる"; return }
    $out = $Value | node $script:wrangler pages secret put $Name --project-name $Project 2>&1
    if ($LASTEXITCODE -ne 0) { throw "$Name を入れられませんでした。wrangler login が切れていないか確かめてください。" }
    Write-Host "  $Name を入れました" -ForegroundColor Green
}

function Publish-Again {
    if ($DryRun) { Write-Host '（試し）今の版をもう一度公開する'; return }
    $token = [string](node $script:wrangler auth token 2>$null | Select-Object -Last 1)
    $headers = @{ Authorization = "Bearer $($token.Trim())" }
    $api = 'https://api.cloudflare.com/client/v4/accounts'
    $account = @((Invoke-RestMethod $api -Headers $headers).result)[0].id
    $base = "$api/$account/pages/projects/$Project"
    $current = (Invoke-RestMethod $base -Headers $headers).result.canonical_deployment.id
    $new = (Invoke-RestMethod "$base/deployments/$current/retry" -Method Post -Headers $headers).result.id
    Write-Host '  今の版をもう一度公開しています（1 分ほど）…'
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Seconds 6
        $stage = (Invoke-RestMethod "$base/deployments/$new" -Headers $headers).result.latest_stage
        if ($stage.status -eq 'failure') { throw '公開に失敗しました。前の版のまま動いています。' }
        if ($stage.name -eq 'deploy' -and $stage.status -eq 'success') { Write-Host '  公開できました' -ForegroundColor Green; return }
    }
    throw '公開が 4 分たっても終わりません。Cloudflare の画面で確かめてください。'
}

$script:wrangler = Find-Wrangler
$items = if ($Line) {
    @(
        @('LINE_DAI_CHANNEL_ACCESS_TOKEN', '1/2 DAI の公式 LINE のチャネルアクセストークン（LINE Developers → DAI のチャネル →「Messaging API設定」のいちばん下。「再発行」は押さない）'),
        @('LINE_NOTIFY_TO_USER_ID', '2/2 自分の LINE のユーザー ID（同じチャネルの「チャネル基本設定」の「あなたのユーザーID」。U で始まる）')
    )
} else {
    @(
        @('GROKBOT_WEBHOOK_URL', '1/3 Grok Bot のルーティンの「Webhook URL」'),
        @('GROKBOT_WEBHOOK_KEY', '2/3 同じ画面の「Webhookキー」（「コピー」ボタンで写す）'),
        @('UPDATE_GITHUB_TOKEN', '3/3 GitHub で作った鍵（github_pat_ で始まる）')
    )
}
Write-Host "置き場「$Project」に値を入れます。貼った値は画面に出ません。"
$values = [ordered]@{}
foreach ($item in $items) {
    $value = Read-Value $item[0] $item[1]
    if ($value) { $values[$item[0]] = $value }
}
if ($Line -and $values.Count -gt 0) {
    $keep = Join-Path $HOME '.xandurbolte-signing/line-notify-secret.txt'
    if (Test-Path -LiteralPath $keep) { $secret = (Get-Content -LiteralPath $keep -Raw).Trim() }
    else {
        $secret = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
        if (-not $DryRun) { [IO.File]::WriteAllText($keep, $secret) }
    }
    $values['LINE_NOTIFY_SHARED_SECRET'] = $secret
}
Write-Host ''
if ($values.Count -eq 0) { Write-Host '何も入れませんでした。'; exit 0 }
foreach ($name in $values.Keys) { Set-PagesSecret $name $values[$name] }
Publish-Again
Write-Host "終わりです。入れた物: $($values.Keys -join '・')" -ForegroundColor Green
