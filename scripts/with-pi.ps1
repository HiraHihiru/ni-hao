param([Parameter(ValueFromRemainingArguments = $true)][string[]]$AssistantArgs)
$ErrorActionPreference = 'Stop'
if (-not $AssistantArgs.Count) { $AssistantArgs = @('doctor') }
$qqApplication = Split-Path -Parent $PSScriptRoot
$qqPreviousKey = $env:COMMANDCODE_API_KEY
$qqPreviousBase = $env:COMMANDCODE_BASE_URL
try {
    if ($env:QQBOT_MODEL_PROVIDER -eq 'commandcode' -and -not $env:COMMANDCODE_API_KEY) {
        $qqReadProvider = @'
import json, os, pathlib, subprocess, sys
try:
    p = json.loads((pathlib.Path.home()/'.pi/agent/models.json').read_text())['providers']['commandcode']
    k = p['apiKey']
    if k.startswith('!'):
        k = subprocess.check_output(k[1:], shell=True, text=True, stderr=subprocess.DEVNULL, timeout=10).strip()
    else:
        k = os.environ.get(k, k)
    if not k:
        raise ValueError()
    print(json.dumps({'key':k, 'base':p['baseUrl']}))
except Exception:
    print('Cannot read existing CommandCode configuration', file=sys.stderr)
    sys.exit(1)
'@
        $qqProviderJson = & wsl.exe -d Ubuntu-24.04 --exec python3 -c $qqReadProvider
        if ($LASTEXITCODE -ne 0) { throw 'Cannot load existing CommandCode configuration' }
        $qqProvider = ($qqProviderJson -join "`n") | ConvertFrom-Json
        $env:COMMANDCODE_API_KEY = $qqProvider.key
        if (-not $env:COMMANDCODE_BASE_URL) { $env:COMMANDCODE_BASE_URL = $qqProvider.base }
    }
    & node.exe (Join-Path $qqApplication 'src/cli.ts') @AssistantArgs
    $qqResult = $LASTEXITCODE
} finally {
    $env:COMMANDCODE_API_KEY = $qqPreviousKey
    $env:COMMANDCODE_BASE_URL = $qqPreviousBase
}
exit $qqResult
