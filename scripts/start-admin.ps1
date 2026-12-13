[CmdletBinding()]
param(
    [string]$ManifestPath,
    [string]$Database,
    [string]$Group,
    [string]$Groups,
    [string]$HostAddress = '127.0.0.1',
    [int]$Port = 4310,
    [string]$InventoryPath,
    [string]$CaptureDir,
    [string]$BackupDir,
    [string]$EvalDraftsDir,
    [string]$TokenFile,
    [string]$OneBotWebUiUrl,
    [string]$OneBotWsUrl,
    [string]$OneBotTokenFile,
    [string]$OneBotSettingsPath,
    [string]$StateFile,
    [switch]$ReadOnly
)

$ErrorActionPreference = 'Stop'

$qqApp = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)).TrimEnd('\')
$qqCli = Join-Path $qqApp 'src/admin/cli.ts'
if (-not [IO.File]::Exists($qqCli)) {
    throw 'src/admin/cli.ts is missing'
}

$qqNodeCmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $qqNodeCmd) {
    $qqNodeCmd = Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1
}
$qqNode = $qqNodeCmd.Source

$hasManifest = -not [string]::IsNullOrWhiteSpace($ManifestPath)
$hasDbOrGroup = (-not [string]::IsNullOrWhiteSpace($Database)) -or (-not [string]::IsNullOrWhiteSpace($Group)) -or (-not [string]::IsNullOrWhiteSpace($Groups))
if ($hasManifest -and $hasDbOrGroup) {
    throw 'Specify either -ManifestPath or -Database/-Group/-Groups, not both'
}

$nodeArgs = @($qqCli, '--host', $HostAddress, '--port', [string]$Port)
if (-not [string]::IsNullOrWhiteSpace($StateFile)) {
    $resolvedStateFile = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($StateFile)
    $nodeArgs += @('--state-file', $resolvedStateFile)
}
if ($hasManifest) {
    $resolvedManifest = (Resolve-Path -LiteralPath $ManifestPath -ErrorAction Stop).Path
    $nodeArgs += @('--manifest', $resolvedManifest)
} elseif ($hasDbOrGroup) {
    $resolvedDb = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Database)
    $nodeArgs += @('--db', $resolvedDb)
    if (-not [string]::IsNullOrWhiteSpace($Group)) {
        $nodeArgs += @('--group', $Group)
    }
    if (-not [string]::IsNullOrWhiteSpace($Groups)) {
        $nodeArgs += @('--groups', $Groups)
    }
}

if (-not [string]::IsNullOrWhiteSpace($InventoryPath)) {
    $nodeArgs += @('--inventory', (Resolve-Path -LiteralPath $InventoryPath -ErrorAction Stop).Path)
}
if (-not [string]::IsNullOrWhiteSpace($CaptureDir)) {
    $nodeArgs += @('--capture-dir', (Resolve-Path -LiteralPath $CaptureDir -ErrorAction Stop).Path)
}
if (-not [string]::IsNullOrWhiteSpace($BackupDir)) {
    $resolvedBackup = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($BackupDir)
    $nodeArgs += @('--backup-dir', $resolvedBackup)
}
if (-not [string]::IsNullOrWhiteSpace($EvalDraftsDir)) {
    $resolvedEval = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($EvalDraftsDir)
    $nodeArgs += @('--eval-drafts-dir', $resolvedEval)
}
if (-not [string]::IsNullOrWhiteSpace($OneBotWebUiUrl)) {
    $nodeArgs += @('--onebot-webui-url', $OneBotWebUiUrl)
}
if (-not [string]::IsNullOrWhiteSpace($OneBotWsUrl)) {
    $nodeArgs += @('--onebot-ws-url', $OneBotWsUrl)
}
if ($ReadOnly) {
    $nodeArgs += '--readonly'
}

$hadPrevToken = Test-Path Env:\QQBOT_ADMIN_TOKEN
$prevToken = $env:QQBOT_ADMIN_TOKEN
$tokenSet = $false
$hadPrevOneBotToken = Test-Path Env:\QQBOT_ADMIN_ONEBOT_TOKEN
$prevOneBotToken = $env:QQBOT_ADMIN_ONEBOT_TOKEN
$oneBotTokenSet = $false
$hadPrevObWs = Test-Path Env:\ONEBOT_WS_URL
$prevObWs = $env:ONEBOT_WS_URL
$hadPrevObTok = Test-Path Env:\ONEBOT_TOKEN
$prevObTok = $env:ONEBOT_TOKEN
$settingsLoaded = $false
try {
    if (-not [string]::IsNullOrWhiteSpace($OneBotSettingsPath)) {
        $resolvedSettings = (Resolve-Path -LiteralPath $OneBotSettingsPath -ErrorAction Stop).Path
        if (-not [IO.File]::Exists($resolvedSettings)) {
            throw 'OneBotSettingsPath does not exist'
        }
        . $resolvedSettings
        $settingsLoaded = $true
    }
    if (-not [string]::IsNullOrWhiteSpace($TokenFile)) {
        $resolvedTokenFile = (Resolve-Path -LiteralPath $TokenFile -ErrorAction Stop).Path
        if (-not [IO.File]::Exists($resolvedTokenFile)) {
            throw 'TokenFile does not exist'
        }
        $secretValue = [IO.File]::ReadAllText($resolvedTokenFile, [Text.Encoding]::UTF8).Trim()
        if ([string]::IsNullOrWhiteSpace($secretValue)) {
            throw 'TokenFile is empty'
        }
        $env:QQBOT_ADMIN_TOKEN = $secretValue
        $tokenSet = $true
    }
    if (-not [string]::IsNullOrWhiteSpace($OneBotTokenFile)) {
        $resolvedObTokenFile = (Resolve-Path -LiteralPath $OneBotTokenFile -ErrorAction Stop).Path
        if (-not [IO.File]::Exists($resolvedObTokenFile)) {
            throw 'OneBotTokenFile does not exist'
        }
        $obSecret = [IO.File]::ReadAllText($resolvedObTokenFile, [Text.Encoding]::UTF8).Trim()
        if ([string]::IsNullOrWhiteSpace($obSecret)) {
            throw 'OneBotTokenFile is empty'
        }
        $env:QQBOT_ADMIN_ONEBOT_TOKEN = $obSecret
        $oneBotTokenSet = $true
    }

    Push-Location $qqApp
    try {
        & $qqNode @nodeArgs
        exit $LASTEXITCODE
    } finally {
        Pop-Location
    }
} finally {
    if ($tokenSet) {
        if ($hadPrevToken) {
            $env:QQBOT_ADMIN_TOKEN = $prevToken
        } else {
            Remove-Item Env:\QQBOT_ADMIN_TOKEN -ErrorAction SilentlyContinue
        }
    }
    if ($oneBotTokenSet) {
        if ($hadPrevOneBotToken) {
            $env:QQBOT_ADMIN_ONEBOT_TOKEN = $prevOneBotToken
        } else {
            Remove-Item Env:\QQBOT_ADMIN_ONEBOT_TOKEN -ErrorAction SilentlyContinue
        }
    }
    if ($settingsLoaded) {
        if ($hadPrevObWs) {
            $env:ONEBOT_WS_URL = $prevObWs
        } else {
            Remove-Item Env:\ONEBOT_WS_URL -ErrorAction SilentlyContinue
        }
        if ($hadPrevObTok) {
            $env:ONEBOT_TOKEN = $prevObTok
        } else {
            Remove-Item Env:\ONEBOT_TOKEN -ErrorAction SilentlyContinue
        }
    }
}
