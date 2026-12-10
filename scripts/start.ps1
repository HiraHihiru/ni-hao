[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ConfigPath,
    [Parameter(Mandatory = $true)][string]$Database,
    [string]$Group,
    [string]$Groups,
    [Parameter(Mandatory = $true)][string]$Self,
    [Parameter(Mandatory = $true)][string]$LogDirectory
)

$ErrorActionPreference = 'Stop'

$hasGroup = -not [string]::IsNullOrWhiteSpace($Group)
$hasGroups = -not [string]::IsNullOrWhiteSpace($Groups)
if (-not $hasGroup -and -not $hasGroups) { throw 'Specify -Group or -Groups' }
if ($hasGroup -and $hasGroups) { throw 'Specify either -Group or -Groups, not both' }
if ($hasGroup -and $Group -notmatch '^[a-zA-Z0-9_-]{1,64}$') { throw 'Group must match ^[a-zA-Z0-9_-]{1,64}$' }
$qqGroupList = @()
if ($hasGroups) {
    $qqGroupList = @($Groups -split '[\s,;]+' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if ($qqGroupList.Count -lt 1 -or $qqGroupList.Count -gt 32) { throw 'Groups must contain 1 to 32 valid group ids' }
    foreach ($g in $qqGroupList) {
        if ($g -notmatch '^[a-zA-Z0-9_-]{1,64}$') { throw 'Each entry in Groups must match ^[a-zA-Z0-9_-]{1,64}$' }
    }
    if (@($qqGroupList | Select-Object -Unique).Count -ne $qqGroupList.Count) { throw 'Groups must not contain duplicate group ids' }
}
if ($Self -notmatch '^\d{1,20}$') { throw 'Self must be a numeric account id' }

$qqConfigPath = (Resolve-Path -LiteralPath $ConfigPath -ErrorAction Stop).Path
if (-not (Test-Path -LiteralPath $qqConfigPath -PathType Leaf)) { throw 'ConfigPath must be an existing file' }
if ([System.IO.Path]::GetExtension($qqConfigPath) -ne '.ps1') { throw 'ConfigPath must be a PowerShell .ps1 file' }

$qqLogRoot = (Resolve-Path -LiteralPath $LogDirectory -ErrorAction Stop).Path
if (-not (Test-Path -LiteralPath $qqLogRoot -PathType Container)) { throw 'LogDirectory must be an existing directory' }

$qqRunner = Join-Path $PSScriptRoot 'with-pi.ps1'
if (-not (Test-Path -LiteralPath $qqRunner -PathType Leaf)) { throw 'scripts/with-pi.ps1 is missing' }

# with-pi.ps1 calls exit, so a child host keeps this launcher's log and exit handling alive.
$qqHost = Join-Path $PSHOME 'powershell.exe'
if (-not (Test-Path -LiteralPath $qqHost -PathType Leaf)) { $qqHost = Join-Path $PSHOME 'pwsh.exe' }
if (-not (Test-Path -LiteralPath $qqHost -PathType Leaf)) { throw 'Cannot locate a PowerShell host for scripts/with-pi.ps1' }

$qqDatabasePath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Database)
$qqInvariant = [System.Globalization.CultureInfo]::InvariantCulture
$qqStamp = (Get-Date).ToUniversalTime().ToString('yyyyMMdd-HHmmssZ', $qqInvariant)
$qqLogPath = $null
for ($qqAttempt = 0; $qqAttempt -lt 10 -and $null -eq $qqLogPath; $qqAttempt++) {
    $qqCandidate = Join-Path $qqLogRoot ("qqbot-{0}-{1}.log" -f $qqStamp, [guid]::NewGuid().ToString('N').Substring(0, 8))
    try {
        $qqStream = [System.IO.File]::Open($qqCandidate, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
        $qqStream.Dispose()
        $qqLogPath = $qqCandidate
    }
    catch [System.IO.IOException] {
    }
}
if ($null -eq $qqLogPath) { throw 'Cannot create a unique log file in LogDirectory' }

$qqUtf8 = New-Object System.Text.UTF8Encoding($false)

function Write-QqbotLogRecord([string]$Message) {
    $record = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $qqInvariant), $Message
    [System.IO.File]::AppendAllText($qqLogPath, $record + [Environment]::NewLine, $qqUtf8)
}

# -File would drop option-like tokens such as --db, so pass the run through environment variables.
$qqReported = @{
    Runner = $env:QQBOT_START_RUNNER
    Database = $env:QQBOT_START_DB
    Group = $env:QQBOT_START_GROUP
    Groups = $env:QQBOT_START_GROUPS
    Self = $env:QQBOT_START_SELF
}
$env:QQBOT_START_RUNNER = $qqRunner
$env:QQBOT_START_DB = $qqDatabasePath
if ($hasGroups) {
    $env:QQBOT_START_GROUPS = ($qqGroupList -join ',')
    Remove-Item Env:\QQBOT_START_GROUP -ErrorAction SilentlyContinue
    $qqChildCommand = '$global:LASTEXITCODE = $null; & $env:QQBOT_START_RUNNER run --db $env:QQBOT_START_DB --groups $env:QQBOT_START_GROUPS --self $env:QQBOT_START_SELF; if ($null -eq $global:LASTEXITCODE) { exit 1 }; exit $global:LASTEXITCODE'
    $qqStartTarget = ('groups=' + $env:QQBOT_START_GROUPS)
} else {
    $env:QQBOT_START_GROUP = $Group
    Remove-Item Env:\QQBOT_START_GROUPS -ErrorAction SilentlyContinue
    $qqChildCommand = '$global:LASTEXITCODE = $null; & $env:QQBOT_START_RUNNER run --db $env:QQBOT_START_DB --group $env:QQBOT_START_GROUP --self $env:QQBOT_START_SELF; if ($null -eq $global:LASTEXITCODE) { exit 1 }; exit $global:LASTEXITCODE'
    $qqStartTarget = ('group=' + $Group)
}
$env:QQBOT_START_SELF = $Self

[Console]::Out.WriteLine(("Log: {0}" -f $qqLogPath))
$qqExitCode = 1
try {
    Write-QqbotLogRecord ("start database={0} {1} self={2}" -f $qqDatabasePath, $qqStartTarget, $Self)
    . $qqConfigPath | Out-Null
    $ErrorActionPreference = 'Stop'
    Write-QqbotLogRecord 'configuration loaded'

    $qqPreviousPreference = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $global:LASTEXITCODE = $null
        & $qqHost -NoProfile -ExecutionPolicy Bypass -Command $qqChildCommand 2>&1 | ForEach-Object {
            $qqLine = ([string]$_).TrimEnd("`r", "`n")
            [Console]::Out.WriteLine($qqLine)
            Write-QqbotLogRecord $qqLine
        }
        $qqExitCode = $global:LASTEXITCODE
        if ($null -eq $qqExitCode) { throw 'with-pi.ps1 did not report an exit code' }
    }
    finally {
        $ErrorActionPreference = $qqPreviousPreference
    }
    Write-QqbotLogRecord ("exit {0}" -f $qqExitCode)
}
catch {
    Write-QqbotLogRecord ("failed {0}" -f $_.Exception.Message)
    [Console]::Error.WriteLine($_.Exception.Message)
    $qqExitCode = 1
}
finally {
    $env:QQBOT_START_RUNNER = $qqReported.Runner
    $env:QQBOT_START_DB = $qqReported.Database
    $env:QQBOT_START_GROUP = $qqReported.Group
    $env:QQBOT_START_GROUPS = $qqReported.Groups
    $env:QQBOT_START_SELF = $qqReported.Self
}
exit $qqExitCode
