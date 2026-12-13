[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$qqApp = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)).TrimEnd('\')
$qqCli = Join-Path $qqApp 'src\admin\cli.ts'

function Pause-OnExit([string]$Message) {
    Write-Host ''
    Write-Host $Message -ForegroundColor Yellow
    Write-Host '按任意键关闭此窗口...'
    $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown')
}

function Test-ExistingAdmin([int]$Port) {
    try {
        $resp = Invoke-WebRequest -Uri ("http://127.0.0.1:{0}/api/setup/status" -f $Port) -UseBasicParsing -TimeoutSec 1 -ErrorAction Stop
        if ($resp.StatusCode -eq 200 -and $resp.Content -and $resp.Content.Contains('"setupRequired"')) {
            return $true
        }
    } catch {
        return $false
    }
    return $false
}

function Test-PortFree([int]$Port) {
    $listener = $null
    try {
        $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $Port)
        $listener.Start()
        return $true
    } catch {
        return $false
    } finally {
        if ($null -ne $listener) {
            $listener.Stop()
        }
    }
}

try {
    $nodeCmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $nodeCmd) {
        $nodeCmd = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if ($null -eq $nodeCmd) {
        Pause-OnExit '未检测到 Node.js。请先安装 Node.js >= 24：https://nodejs.org/'
        exit 1
    }
    $nodeExe = $nodeCmd.Source
    $verText = (& $nodeExe -p 'process.versions.node.split(".")[0]')
    $majorVer = 0
    if (-not [int]::TryParse([string]$verText, [ref]$majorVer) -or $majorVer -lt 24) {
        Pause-OnExit ("当前 Node.js 版本过低（检测到 {0}.x），请升级到 Node.js >= 24：https://nodejs.org/" -f $verText)
        exit 1
    }

    if (-not [IO.File]::Exists($qqCli)) {
        Pause-OnExit '未找到 src/admin/cli.ts，请确认应用目录完整。'
        exit 1
    }

    $uiIndex = Join-Path $qqApp 'admin-ui\dist\index.html'
    if (-not [IO.File]::Exists($uiIndex)) {
        Write-Host '首次启动：正在构建控制台前端界面...' -ForegroundColor Cyan
        $npmCmd = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -eq $npmCmd) {
            $npmCmd = Get-Command npm -CommandType Application -ErrorAction Stop | Select-Object -First 1
        }
        Push-Location $qqApp
        try {
            if (-not [IO.Directory]::Exists((Join-Path $qqApp 'admin-ui\node_modules'))) {
                & $npmCmd.Source --prefix admin-ui ci
                if ($LASTEXITCODE -ne 0) { throw 'admin-ui 依赖安装失败' }
            }
            & $npmCmd.Source run admin:build
            if ($LASTEXITCODE -ne 0) { throw 'admin-ui 构建失败' }
        } finally {
            Pop-Location
        }
    }

    foreach ($p in 4310..4330) {
        if (Test-ExistingAdmin -Port $p) {
            $existingUrl = "http://127.0.0.1:$p"
            Write-Host ("检测到 QQBot 控制台已在运行：{0}" -f $existingUrl) -ForegroundColor Green
            Start-Process $existingUrl
            Pause-OnExit '已在浏览器中打开现有控制台。'
            exit 0
        }
    }

    $chosenPort = $null
    foreach ($p in 4310..4330) {
        if (Test-PortFree -Port $p) {
            $chosenPort = $p
            break
        }
    }
    if ($null -eq $chosenPort) {
        Pause-OnExit '端口 4310..4330 均已被占用，请释放端口后重试。'
        exit 1
    }

    $url = "http://127.0.0.1:$chosenPort"
    Write-Host '==========================================' -ForegroundColor Cyan
    Write-Host ('  QQBot 控制台正在启动: ' + $url) -ForegroundColor Green
    Write-Host '  关闭此窗口即停止控制台' -ForegroundColor Yellow
    Write-Host '==========================================' -ForegroundColor Cyan

    Start-Process $url

    Push-Location $qqApp
    try {
        & $nodeExe $qqCli --host 127.0.0.1 --port ([string]$chosenPort)
        if ($LASTEXITCODE -ne 0) {
            Pause-OnExit ("控制台异常退出，退出码：{0}" -f $LASTEXITCODE)
            exit $LASTEXITCODE
        }
    } finally {
        Pop-Location
    }
} catch {
    Pause-OnExit ("启动失败：{0}" -f $_.Exception.Message)
    exit 1
}
