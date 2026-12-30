[CmdletBinding()]
param(
    [Parameter(Position = 0)][string]$Action = 'help',
    [string]$ManifestPath,
    $TimeoutSeconds = 20,
    [switch]$Help
)

$ErrorActionPreference = 'Stop'
$qqCode = 'OPERATION_FAILED'
$qqPhase = 'validation'
$qqLock = $null
$qqTicket = $null
$qqApp = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot)).TrimEnd('\')

function Write-Result($Value) { [Console]::Out.WriteLine(($Value | ConvertTo-Json -Depth 12 -Compress)) }
function Quote-Argument([string]$Value) { return '"' + [regex]::Replace([regex]::Replace($Value, '(\\*)"', '$1$1\"'), '(\\+)$', '$1$1') + '"' }
function Escape-PsSingleQuoted([string]$Value) {
    if ($null -eq $Value) { return '' }
    if ($Value -match '[\x00-\x1f\x7f]') { throw 'control characters are not allowed in PowerShell literals' }
    return [regex]::Replace($Value, "['\u2018\u2019\u201A\u201B]", '$&$&')
}
function Invoke-Node([string[]]$Arguments) {
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $script:qqNode
    $info.Arguments = (($Arguments | ForEach-Object { Quote-Argument $_ }) -join ' ')
    $info.WorkingDirectory = $qqApp
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $info.StandardErrorEncoding = [Text.Encoding]::UTF8
    $child = [Diagnostics.Process]::Start($info)
    try {
        $stdout = $child.StandardOutput.ReadToEndAsync()
        $stderr = $child.StandardError.ReadToEndAsync()
        if (-not $child.WaitForExit(8000)) { $child.Kill(); throw 'helper timeout' }
        if ($child.ExitCode -ne 0) { throw 'helper failed' }
        return $stdout.Result | ConvertFrom-Json
    } finally { $child.Dispose() }
}
function Read-Status {
    $diagnosis = Invoke-Node -Arguments @((Join-Path $qqApp 'src/cli.ts'), 'diagnose', '--db', $qqManifest.database, '--group', $script:qqPrimaryGroup, '--message', '0')
    return $diagnosis
}
function Read-Receipt {
    if (-not [IO.File]::Exists($qqReceiptPath)) { return $null }
    if ((Get-Item -LiteralPath $qqReceiptPath).Length -gt 8192) { throw 'receipt too large' }
    return [IO.File]::ReadAllText($qqReceiptPath) | ConvertFrom-Json
}
function Test-Ownership($Receipt, $Status) {
    return $null -ne $Receipt -and $null -ne $Status.runtime -and
        $Receipt.schemaVersion -eq 1 -and $Receipt.deploymentId -ceq $qqManifest.deploymentId -and
        $Receipt.applicationRoot -ceq $qqApp -and $Receipt.database -ceq $qqManifest.database -and
        $Receipt.pid -eq $Status.runtime.pid -and $Receipt.processIdentity -ceq $Status.runtime.processIdentity -and
        $Receipt.instanceId -ceq $Status.runtime.instanceId -and $Receipt.databasePathHash -ceq $Status.runtime.databasePathHash -and
        $Receipt.managedStartupId -match '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$' -and
        $Receipt.managedStartupId -ceq $Status.runtime.managedStartupId
}
function Finalize-Stop($Receipt) {
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    do {
        $result = Invoke-Node -Arguments @((Join-Path $qqApp 'src/ops/ops-runtime.ts'), 'finalize-stop', $qqManifest.database, ($Receipt | ConvertTo-Json -Compress))
        if ($result.kind -eq 'stopped') { return }
        if ($result.kind -ne 'lease-unavailable') { $script:qqCode = 'STOP_FINALIZATION_FAILED'; throw 'stop finalization failed' }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    throw 'lease not released'
}
function Stop-Owned {
    $script:qqCode = 'OWNERSHIP_REQUIRED'
    $receipt = Read-Receipt
    $status = Read-Status
    if (-not (Test-Ownership $receipt $status)) { throw 'ownership mismatch' }
    $held = [QqOps.ProcessHandle]::Open([int]$receipt.pid)
    try {
        if ($held.Identity -cne $receipt.processIdentity) { throw 'process replaced' }
        $status = Read-Status
        if (-not (Test-Ownership $receipt $status)) { throw 'runtime replaced' }
        $held.Terminate()
        if (-not $held.Wait($TimeoutSeconds * 1000)) { throw 'stop timeout' }
    } finally { $held.Dispose() }
    $script:qqCode = 'LEASE_NOT_RELEASED'
    Finalize-Stop $receipt
    [IO.File]::Delete($qqReceiptPath)
}
function Start-Owned {
    $script:qqPhase = 'preflight'
    $script:qqCode = 'RUNTIME_ALREADY_PRESENT'
    $before = Read-Status
    if ($before.runtimeStatus -notin @('not-recorded', 'not-running')) { throw 'runtime present or unknown' }
    $receipt = Read-Receipt
    if ($null -ne $receipt -and $before.process -eq 'alive') { throw 'existing process' }
    $nonce = [guid]::NewGuid().ToString()
    $script:qqCode = 'START_FAILED'
    $startPath = Join-Path $qqApp 'scripts/start.ps1'
    $command = '& ' + ("'" + (Escape-PsSingleQuoted $startPath) + "'")
    $groupArgPair = if ($script:qqGroups.Count -gt 1) { @('Groups', ($script:qqGroups -join ',')) } else { @('Group', $script:qqPrimaryGroup) }
    foreach ($pair in @(@('ConfigPath', $qqManifest.configPath), @('Database', $qqManifest.database), $groupArgPair, @('Self', $qqManifest.selfId), @('LogDirectory', $qqManifest.logDirectory))) {
        $command += ' -' + $pair[0] + " '" + (Escape-PsSingleQuoted $pair[1]) + "'"
    }
    $command += ' *> $null'
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    $previous = $env:QQBOT_MANAGED_STARTUP_ID
    try {
        $script:qqPhase = 'launch'
        $env:QQBOT_MANAGED_STARTUP_ID = $nonce
        $script:qqTicket = [QqOps.StartupJob]::Launch($qqPowerShell, ('"' + $qqPowerShell + '" -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + $encoded), $qqApp)
    } finally { $env:QQBOT_MANAGED_STARTUP_ID = $previous }
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    $script:qqPhase = 'wait-ready'
    do {
        $status = Read-Status
        if ($null -ne $status.runtime -and $status.runtime.managedStartupId -ceq $nonce -and $status.runtimeStatus -eq 'observed-live' -and $status.lifecycle -eq 'ready') {
            $held = [QqOps.ProcessHandle]::Open([int]$status.runtime.pid)
            try {
                $script:qqPhase = 'ownership'
                if ($held.Identity -cne $status.runtime.processIdentity -or -not $qqTicket.Contains($held)) { throw 'unowned runtime' }
                $receipt = [ordered]@{ schemaVersion = 1; deploymentId = $qqManifest.deploymentId; applicationRoot = $qqApp; database = $qqManifest.database; pid = $status.runtime.pid; processIdentity = $held.Identity; instanceId = $status.runtime.instanceId; databasePathHash = $status.runtime.databasePathHash; managedStartupId = $nonce }
                $temp = $qqReceiptPath + '.' + $nonce + '.tmp'
                try {
                    $script:qqPhase = 'receipt-publication'
                    [IO.File]::WriteAllText($temp, ($receipt | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
                    if ([IO.File]::Exists($qqReceiptPath)) { [IO.File]::Replace($temp, $qqReceiptPath, [NullString]::Value) } else { [IO.File]::Move($temp, $qqReceiptPath) }
                    $script:qqPhase = 'release'
                    $qqTicket.Release()
                } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
                return $status
            } finally { $held.Dispose() }
        }
        if ($qqTicket.Exited) { throw 'launcher exited' }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    $script:qqCode = 'START_TIMEOUT'
    throw 'start timeout'
}

try {
    if ($Help -or $Action -in @('help', '--help', '-h')) {
        Write-Result @{ schemaVersion = 1; commands = @('status', 'start', 'stop', 'restart', 'check-model'); usage = 'powershell.exe -NoProfile -File scripts/ops.ps1 <command> -ManifestPath C:\qqbot-ops\deployment.json [-TimeoutSeconds 2..30; check-model 2..90, default 60]'; manifest = @{ schemaVersion = 1; deploymentId = 'local-main'; applicationRoot = $qqApp; configPath = 'C:\qqbot-ops\config.ps1'; database = 'C:\qqbot-ops\data\knowledge.sqlite'; group = '101'; selfId = '42'; logDirectory = 'C:\qqbot-ops\logs'; stateDirectory = 'C:\qqbot-ops\state'; acceptanceCasePath = 'C:\qqbot-ops\case.json' } }
        exit 0
    }
    $qqCode = 'INVALID_ARGUMENT'
    if ($Action -notin @('status', 'start', 'stop', 'restart', 'check-model') -or -not $ManifestPath) { throw 'invalid arguments' }
    if ($Action -eq 'check-model' -and -not $PSBoundParameters.ContainsKey('TimeoutSeconds')) { $TimeoutSeconds = 60 }
    $qqParsedTimeout = 0
    $qqTimeoutLimit = if ($Action -eq 'check-model') { 90 } else { 30 }
    if (-not [int]::TryParse([string]$TimeoutSeconds, [ref]$qqParsedTimeout) -or $qqParsedTimeout -lt 2 -or $qqParsedTimeout -gt $qqTimeoutLimit) { throw 'invalid timeout' }
    $TimeoutSeconds = $qqParsedTimeout
    $qqCode = 'INVALID_MANIFEST'
    $qqNode = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    if ((Get-Item -LiteralPath $ManifestPath).Length -gt 16384) { throw 'manifest too large' }
    $parseManifest = 'const fs=require("node:fs");const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8").replace(/^\uFEFF/,""));if(!r||Array.isArray(r)||typeof r!=="object")process.exit(1);console.log(JSON.stringify(r));'
    $qqManifest = Invoke-Node -Arguments @('-e', $parseManifest, (Resolve-Path -LiteralPath $ManifestPath).Path)
    $required = @('schemaVersion', 'deploymentId', 'applicationRoot', 'configPath', 'database', 'selfId', 'logDirectory', 'stateDirectory')
    $allowed = $required + @('group', 'groups', 'groupAliases', 'acceptanceCasePath')
    $names = @($qqManifest.PSObject.Properties.Name)
    foreach ($name in $names) { if ($name -cnotin $allowed) { throw 'unknown manifest field' } }
    foreach ($name in $required) { if ($name -cnotin $names) { throw 'missing manifest field' } }
    if ('group' -cnotin $names -and 'groups' -cnotin $names) { throw 'missing manifest field' }
    if ($qqManifest.schemaVersion -ne 1 -or ($qqManifest.schemaVersion -isnot [int] -and $qqManifest.schemaVersion -isnot [long])) { throw 'schema version' }
    foreach ($name in ($required | Where-Object { $_ -ne 'schemaVersion' })) { if ($qqManifest.$name -isnot [string] -or -not $qqManifest.$name -or $qqManifest.$name.Length -gt 1024 -or $qqManifest.$name -match '[\x00-\x1f]') { throw 'invalid string' } }
    if ('group' -cin $names -and ($qqManifest.group -isnot [string] -or $qqManifest.group -cnotmatch '^[a-zA-Z0-9_-]{1,64}$')) { throw 'invalid identifier' }
    $script:qqGroups = @()
    if ('groups' -cin $names) {
        if ($qqManifest.groups -isnot [System.Array]) { throw 'invalid groups array' }
        $rawGroups = @($qqManifest.groups)
        if ($rawGroups.Count -lt 1 -or $rawGroups.Count -gt 32) { throw 'invalid groups count' }
        foreach ($g in $rawGroups) {
            if ($g -isnot [string] -or $g -cnotmatch '^[a-zA-Z0-9_-]{1,64}$') { throw 'invalid identifier' }
            if ($g -cin $script:qqGroups) { throw 'duplicate group' }
            $script:qqGroups += $g
        }
        if ('group' -cin $names -and $qqManifest.group -cnotin $script:qqGroups) { throw 'primary group not in groups' }
    } else {
        $script:qqGroups = @($qqManifest.group)
    }
    $script:qqPrimaryGroup = if ('group' -cin $names) { $qqManifest.group } else { $script:qqGroups[0] }
    if ('groupAliases' -cin $names) {
        if ($qqManifest.groupAliases -isnot [System.Management.Automation.PSCustomObject]) { throw 'invalid groupAliases object' }
        $aliasProps = @($qqManifest.groupAliases.PSObject.Properties)
        if ($aliasProps.Count -gt 32) { throw 'too many group aliases' }
        $seenAliasKeys = @()
        foreach ($prop in $aliasProps) {
            $trimmedKey = ([string]$prop.Name).Trim()
            if ($trimmedKey.Length -lt 1 -or $trimmedKey.Length -gt 64 -or $trimmedKey -match '[\x00-\x1f\x7f]' -or $trimmedKey -match '[:/\\=]') { throw 'invalid group alias key' }
            $lowerKey = $trimmedKey.ToLowerInvariant()
            if ($lowerKey -cin $seenAliasKeys) { throw 'duplicate group alias key' }
            $seenAliasKeys += $lowerKey
            if ($prop.Value -isnot [string] -or $prop.Value -cnotin $script:qqGroups) { throw 'group alias target not in groups' }
        }
    }
    if ($qqManifest.deploymentId -cnotmatch '^[a-zA-Z0-9_-]{1,64}$' -or $qqManifest.selfId -notmatch '^\d{1,20}$') { throw 'invalid identifier' }
    foreach ($name in @('applicationRoot', 'configPath', 'database', 'logDirectory', 'stateDirectory', 'acceptanceCasePath')) {
        if ($name -cnotin $names) { continue }
        if ($qqManifest.$name -isnot [string] -or $qqManifest.$name -notmatch '^[a-zA-Z]:[\\/]' -or $qqManifest.$name -match '[\x00-\x1f]') { throw 'absolute local paths required' }
        $qqManifest.$name = [IO.Path]::GetFullPath($qqManifest.$name).TrimEnd('\')
        if ($name -ne 'applicationRoot' -and ($qqManifest.$name -ieq $qqApp -or $qqManifest.$name.StartsWith($qqApp + '\', [StringComparison]::OrdinalIgnoreCase))) { throw 'external paths required' }
    }
    if ($qqManifest.applicationRoot -ine $qqApp -or [IO.Path]::GetExtension($qqManifest.configPath) -ine '.ps1') { throw 'application mismatch' }
    $qqManifest.applicationRoot = $qqApp
    $qqPowerShell = (Get-Command powershell.exe -CommandType Application | Select-Object -First 1).Source
    $qqReceiptPath = Join-Path $qqManifest.stateDirectory ($qqManifest.deploymentId + '.receipt.json')
    $qqCode = 'STATUS_UNAVAILABLE'
    if ($Action -eq 'status') {
        $status = Read-Status
        $receipt = Read-Receipt
        Write-Result @{ schemaVersion = 1; ok = $true; action = $Action; deploymentId = $qqManifest.deploymentId; owned = (Test-Ownership $receipt $status); diagnosis = $status }
        exit 0
    }
    $qqCode = 'OPERATION_BUSY'
    $qqLock = [IO.File]::Open((Join-Path $qqManifest.stateDirectory ($qqManifest.deploymentId + '.operation.lock')), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
namespace QqOps {
 public sealed class ProcessHandle : IDisposable {
  internal IntPtr Handle;
  internal ProcessHandle(IntPtr h) { Handle=h; }
  public static ProcessHandle Open(int pid) { var h=Native.OpenProcess(0x100001|0x1000, false, pid); if(h==IntPtr.Zero) throw new Exception(); return new ProcessHandle(h); }
  public string Identity { get { long c,e,k,u; if(!Native.GetProcessTimes(Handle,out c,out e,out k,out u))throw new Exception(); return "win32:"+DateTime.FromFileTimeUtc(c).Ticks; } }
  public void Terminate() { if(!Native.TerminateProcess(Handle,1)) throw new Exception(); }
  public bool Wait(int ms) { return Native.WaitForSingleObject(Handle,(uint)ms)==0; }
  public void Dispose(){ if(Handle!=IntPtr.Zero){Native.CloseHandle(Handle);Handle=IntPtr.Zero;} }
 }
 public sealed class StartupJob : IDisposable {
  IntPtr job; ProcessHandle launcher; bool released;
  public static StartupJob Launch(string exe,string command,string cwd) {
   var value=new StartupJob(); value.job=Native.CreateJobObject(IntPtr.Zero,null); if(value.job==IntPtr.Zero)throw new Exception();
   var limits=new Native.EXTENDED(); limits.Basic.Flags=0x2000;
   try { value.SetLimits(limits); var si=new Native.STARTUPINFO(); si.cb=Marshal.SizeOf(si); Native.PROCESSINFO pi;
    if(!Native.CreateProcess(exe,new StringBuilder(command),IntPtr.Zero,IntPtr.Zero,false,0x08000004,IntPtr.Zero,cwd,ref si,out pi)) throw new Exception();
    value.launcher=new ProcessHandle(pi.Process);
    try { if(!Native.AssignProcessToJobObject(value.job,pi.Process)) {value.launcher.Terminate();throw new Exception();} if(Native.ResumeThread(pi.Thread)==0xffffffff)throw new Exception(); }
    finally {Native.CloseHandle(pi.Thread);} return value;
   } catch {value.Dispose();throw;}
  }
  void SetLimits(Native.EXTENDED limits) { if(!Native.SetInformationJobObject(job,9,ref limits,(uint)Marshal.SizeOf(limits)))throw new Exception(); }
  public bool Contains(ProcessHandle process) { bool result; if(!Native.IsProcessInJob(process.Handle,job,out result))throw new Exception();return result; }
  public bool Exited { get {return launcher.Wait(0);} }
  public void Release(){SetLimits(new Native.EXTENDED());released=true;}
  public void Dispose(){
   if(job!=IntPtr.Zero){
    try{if(!released){
     if(!Native.TerminateJobObject(job,1))throw new Exception();
     var deadline=DateTime.UtcNow.AddSeconds(5); Native.ACCOUNTING count;
     do {if(!Native.QueryInformationJobObject(job,1,out count,(uint)Marshal.SizeOf(typeof(Native.ACCOUNTING)),IntPtr.Zero))throw new Exception();if(count.Active==0)break;System.Threading.Thread.Sleep(20);}while(DateTime.UtcNow<deadline);
     if(count.Active!=0)throw new Exception();
    }}finally{Native.CloseHandle(job);job=IntPtr.Zero;}
   }
   if(launcher!=null){launcher.Dispose();launcher=null;}
  }
 }
 internal static class Native {
  [StructLayout(LayoutKind.Sequential)] internal struct BASIC {public long PerProcess,PerJob;public uint Flags;public UIntPtr Min,Max;public uint Active;public UIntPtr Affinity;public uint Priority,Scheduling;}
  [StructLayout(LayoutKind.Sequential)] internal struct IO {public ulong ReadOps,WriteOps,OtherOps,ReadBytes,WriteBytes,OtherBytes;}
  [StructLayout(LayoutKind.Sequential)] internal struct EXTENDED {public BASIC Basic;public IO Io;public UIntPtr ProcessMemory,JobMemory,PeakProcess,PeakJob;}
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] internal struct STARTUPINFO {public int cb;public string reserved,desktop,title;public uint x,y,cx,cy,xc,yc,fill,flags;public short show,reserved2;public IntPtr reservedPtr,input,output,error;}
  [StructLayout(LayoutKind.Sequential)] internal struct PROCESSINFO {public IntPtr Process,Thread;public uint Pid,Tid;}
  [StructLayout(LayoutKind.Sequential)] internal struct ACCOUNTING {public long User,Kernel,PeriodUser,PeriodKernel;public uint Faults,Total,Active,Terminated;}
  [DllImport("kernel32.dll",SetLastError=true)] internal static extern IntPtr OpenProcess(uint access,bool inherit,int pid);
  [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool GetProcessTimes(IntPtr h,out long c,out long e,out long k,out long u);
  [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool TerminateProcess(IntPtr h,uint code);
  [DllImport("kernel32.dll")] internal static extern uint WaitForSingleObject(IntPtr h,uint ms);
  [DllImport("kernel32.dll")] internal static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] internal static extern IntPtr CreateJobObject(IntPtr attr,string name);
  [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool SetInformationJobObject(IntPtr job,int cls,ref EXTENDED info,uint size);
  [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
  [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool IsProcessInJob(IntPtr process,IntPtr job,out bool result);
  [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool TerminateJobObject(IntPtr job,uint code);
  [DllImport("kernel32.dll",SetLastError=true)] internal static extern bool QueryInformationJobObject(IntPtr job,int cls,out ACCOUNTING info,uint size,IntPtr returned);
  [DllImport("kernel32.dll",SetLastError=true)] internal static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] internal static extern bool CreateProcess(string exe,StringBuilder cmd,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string cwd,ref STARTUPINFO si,out PROCESSINFO pi);
 }
}
'@
    if ($Action -eq 'check-model') {
        $qqCode = 'MODEL_CHECK_FAILED'
        if (-not $qqManifest.acceptanceCasePath) { throw 'case required' }
        $resultPath = Join-Path $qqManifest.stateDirectory ([guid]::NewGuid().ToString() + '.model-result.json')
        $modelCommand = ". '" + (Escape-PsSingleQuoted $qqManifest.configPath) + "' | Out-Null; "
        $modelCommand += '$report = & ' + "'" + (Escape-PsSingleQuoted $qqNode) + "' '" + (Escape-PsSingleQuoted (Join-Path $qqApp 'src/cli.ts')) + "' model-check --db '" + (Escape-PsSingleQuoted $qqManifest.database) + "' --group '" + (Escape-PsSingleQuoted $script:qqPrimaryGroup) + "' '" + (Escape-PsSingleQuoted $qqManifest.acceptanceCasePath) + "' 2>" + '$null | ConvertFrom-Json; '
        $modelCommand += 'if ($LASTEXITCODE -in @(0,1) -and $report.schemaVersion -eq 1 -and $report.status -in @("passed","failed")) { [IO.File]::WriteAllText(' + "'" + (Escape-PsSingleQuoted $resultPath) + "', (" + '$report | ConvertTo-Json -Depth 8 -Compress)) }; exit 0'
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($modelCommand))
        try {
            $qqTicket = [QqOps.StartupJob]::Launch($qqPowerShell, ('"' + $qqPowerShell + '" -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ' + $encoded), $qqApp)
            $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
            while (-not $qqTicket.Exited -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
            if (-not $qqTicket.Exited -or -not [IO.File]::Exists($resultPath) -or (Get-Item -LiteralPath $resultPath).Length -gt 16384) { throw 'model failed' }
            $qqTicket.Dispose(); $qqTicket = $null
            $sanitize = 'import fs from "node:fs";import {sanitizeFailure} from "./src/model/model-failure.ts";const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));if(r.schemaVersion!==1||!["passed","failed"].includes(r.status))process.exit(1);const report={schemaVersion:1,status:r.status,checks:{answerTerms:r.checks?.answerTerms===true,citations:r.checks?.citations===true,expectedSource:r.checks?.expectedSource===true},evidenceIds:Array.isArray(r.evidenceIds)?r.evidenceIds.filter(x=>typeof x==="string"&&/^[a-zA-Z0-9:_-]{1,100}$/.test(x)).slice(0,20):[]};const failure=sanitizeFailure(r.failure);if(failure)report.failure=failure;console.log(JSON.stringify(report));'
            $report = Invoke-Node -Arguments @('--input-type=module', '-e', $sanitize, $resultPath)
            if ($report.status -eq 'failed') {
                Write-Result @{ schemaVersion = 1; ok = $false; action = $Action; code = 'MODEL_CHECK_FAILED'; report = $report }
                exit 1
            }
            Write-Result @{ schemaVersion = 1; ok = $true; action = $Action; status = 'passed'; report = $report }
        } finally { if ([IO.File]::Exists($resultPath)) { [IO.File]::Delete($resultPath) } }
        exit 0
    }
    if ($Action -in @('stop', 'restart')) { Stop-Owned }
    if ($Action -in @('start', 'restart')) { $null = Start-Owned }
    Write-Result @{ schemaVersion = 1; ok = $true; action = $Action; deploymentId = $qqManifest.deploymentId; status = $(if ($Action -eq 'stop') { 'stopped' } else { 'ready' }) }
} catch {
    $qqFailure = @{ schemaVersion = 1; ok = $false; action = $Action; code = $qqCode }
    if ($Action -in @('start', 'restart')) {
        $reason = switch ($_.Exception.Message) {
            'helper timeout' { 'helper-timeout' }
            'helper failed' { 'helper-failed' }
            'launcher exited' { 'launcher-exited' }
            'unowned runtime' { 'ownership-mismatch' }
            'start timeout' { 'timeout' }
            default { if ($qqPhase -eq 'receipt-publication') { 'publication-failed' } else { 'operation-failed' } }
        }
        $qqFailure.diagnostic = @{ phase = $qqPhase; reason = $reason }
    }
} finally {
    if ($null -ne $qqTicket) {
        try { $qqTicket.Dispose() } catch { $qqFailure = @{ schemaVersion = 1; ok = $false; action = $Action; code = 'CLEANUP_FAILED' } }
    }
    if ($null -ne $qqLock) { $qqLock.Dispose() }
}

if ($null -ne $qqFailure) { Write-Result $qqFailure; exit 1 }

