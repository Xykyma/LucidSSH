# Windows QA launcher. See private/QA_Workflow.md for the local run lifecycle.
[CmdletBinding()]
param(
  [Parameter(Mandatory, Position = 0)]
  [ValidateSet('init', 'smoke', 'cleanup', 'credential', 'ssh')]
  [string]$Command,
  [ValidateSet('start', 'verify')]
  [string]$SshAction,
  [string]$RunId,
  [ValidateSet('dev', 'unpacked', 'portable')]
  [string]$Mode = 'dev',
  [string]$Artifact,
  [string]$Sha256,
  [string]$AsarSha256,
  [string]$Commit,
  [string[]]$ProtectedRoot = @(),
  [switch]$CheckLock,
  [switch]$ChromiumLog,
  [ValidateSet('prepare', 'created', 'authorize-removal', 'removed')]
  [string]$CredentialAction,
  [string]$HostId,
  [switch]$ConfirmInterruptedSave,
  [switch]$DryRun,
  [string]$ConfirmPlan
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$stage = 'windows-x64-without-elevation-required'
$run = $null
$node = $null
$job = $null
$prepared = $false

function Assert-PlainPath([string]$Path) {
  for ($part = $Path; $part; $part = Split-Path -Parent $part) {
    if (Test-Path -LiteralPath $part) {
      $item = Get-Item -LiteralPath $part -Force
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'redirected path' }
    }
  }
}

function Invoke-Evidence {
  $ErrorActionPreference = 'Continue'
  $result = & $node --disable-warning=ExperimentalWarning (Join-Path $PSScriptRoot 'run-evidence.mjs') @args
  if ($LASTEXITCODE -ne 0) { throw 'evidence operation failed' }
  $result
}

function Test-ProcessEvidence($Item, [string]$Role) {
  $ErrorActionPreference = 'Continue'
  $null = & $node --disable-warning=ExperimentalWarning (Join-Path $PSScriptRoot 'run-evidence.mjs') process $run $sid $Item.ProcessId `
    ($Item.CreationDate.ToUniversalTime().ToString('o')) $Item.ExecutablePath "windows:$sessionId" $Role `
    ([QaJob]::Arguments($Item.CommandLine).Length) 2>$null
  $LASTEXITCODE -eq 0
}

function Get-MainProcess($Job, $Launch, [int]$SessionId, [string]$Sid, [int]$ExpectedPid = 0) {
  foreach ($id in $Job.Pids()) {
    if ($ExpectedPid -and $id -ne $ExpectedPid) { continue }
    $item = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
    if (!$item -or !$item.ExecutablePath -or !$item.CommandLine) { continue }
    if ($Launch.mode -eq 'portable') {
      if (![IO.Path]::GetFileName($item.ExecutablePath).Equals('LucidSSH.exe', 'OrdinalIgnoreCase') -or
          !$item.ExecutablePath.StartsWith($Launch.temp + '\', 'OrdinalIgnoreCase')) { continue }
    } elseif (!$item.ExecutablePath.Equals($Launch.executable, 'OrdinalIgnoreCase')) { continue }

    $argv = [QaJob]::Arguments($item.CommandLine)
    if ($argv -match '^--type(?:=|$)') { continue }
    $profile = @($argv -match '^--user-data-dir(?:=|$)')
    $logFlags = @($argv -match '^--(?:enable-logging|log-file)(?:=|$)')
    $logMatches = if ($Launch.chromiumLog) {
      $logFlags.Count -eq 2 -and $logFlags -ccontains '--enable-logging=file' -and
        $logFlags -ccontains "--log-file=$($Launch.chromiumLog)"
    } else { $logFlags.Count -eq 0 }
    $owner = Invoke-CimMethod -InputObject $item -MethodName GetOwnerSid
    if ($profile.Count -ne 1 -or $profile[0] -cne $Launch.flag -or !$logMatches -or
        $owner.ReturnValue -ne 0 -or $owner.Sid -ne $Sid -or $item.SessionId -ne $SessionId -or
        $argv -match '^--(?:inspect|remote-debugging|no-sandbox|disable-setuid-sandbox)' -or
        $id -notin $Job.Pids()) { throw 'actual Electron identity or arguments differ' }
    return $item
  }
}

try {
  if (![Environment]::Is64BitProcess -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { throw 'Windows x64 required' }
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $sid = $identity.User.Value
  $principal = [Security.Principal.WindowsPrincipal]::new($identity)
  if ($identity.IsSystem -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'use the current account without elevation'
  }

  $stage = 'unsafe-environment'
  $profile = (Get-CimInstance Win32_UserProfile -Filter "SID='$sid' AND Loaded=True").LocalPath
  $local = [Environment]::GetFolderPath('LocalApplicationData')
  $roaming = [Environment]::GetFolderPath('ApplicationData')
  if (!$profile -or $env:USERPROFILE -ne $profile -or $env:LOCALAPPDATA -ne $local -or $env:APPDATA -ne $roaming -or
      $local -ne (Join-Path $profile 'AppData\Local') -or $roaming -ne (Join-Path $profile 'AppData\Roaming') -or
      @(Get-ChildItem Env: | Where-Object Name -Match '^(ELECTRON_|PORTABLE_EXECUTABLE_|VITE_|NODE_OPTIONS$|NODE_PATH$|DEBUG$|CHROME_|GIT_|NPM_|NO_SANDBOX$|REMOTE_DEBUGGING_PORT$|V8_INSPECTOR_|__COMPAT_LAYER$|LUCIDSSH_QA_TOOLCHAIN_ROOT$)').Count) {
    throw 'redirected profile or inherited launch overrides'
  }
  $root = Join-Path $local 'LucidSSH-QA'
  $toolchain = Join-Path $PSScriptRoot 'toolchain.ps1'
  Assert-PlainPath $root
  Assert-PlainPath (Join-Path $root 'toolchain')
  Assert-PlainPath $roaming
  $stage = 'invalid-run-arguments'
  if ($ChromiumLog -and ($Command -ne 'smoke' -or $Mode -ne 'unpacked' -or $CheckLock)) {
    throw 'Chromium logging requires one unpacked smoke'
  }
  if ($Command -ne 'init') {
    if ($RunId -cnotmatch '^\d{8}T\d{6}Z-[a-f0-9]{12}-[a-f0-9-]{36}$') { throw 'run ID required' }
    $run = Join-Path (Join-Path $root 'runs') $RunId
    Assert-PlainPath $run
  }

  $stage = 'toolchain-preflight'
  $powershell = Join-Path $PSHOME 'powershell.exe'
  $verified = & $powershell -NoProfile -File $toolchain ensure
  if ($LASTEXITCODE -ne 0) { throw 'toolchain failed' }
  $runtime = @($verified -match '^toolchain: runtime \{')
  if ($runtime.Count -ne 1) { throw 'verified runtime missing' }
  $runtimeJson = $runtime[0].Substring('toolchain: runtime '.Length)
  $node = ($runtimeJson | ConvertFrom-Json).execPath

  if ($Command -eq 'init') {
    $stage = 'init-failed'
    if (!$Commit) { $Commit = git -C (Join-Path $PSScriptRoot '..\..') rev-parse HEAD }
    $roots = @(Join-Path $roaming 'LucidSSH') + $ProtectedRoot
    Invoke-Evidence init $root $sid $Commit @roots
    exit 0
  }
  if ($Command -eq 'cleanup') {
    $stage = 'cleanup-plan-required-or-changed'
    if ($DryRun -and !$ConfirmPlan) { Invoke-Evidence dry-run $run $sid }
    elseif (!$DryRun -and $ConfirmPlan) { Invoke-Evidence apply $run $sid $ConfirmPlan }
    else { throw 'request a dry-run or provide the approved SHA-256' }
    exit 0
  }
  if ($Command -eq 'credential') {
    $stage = 'invalid-credential-receipt'
    if (!$CredentialAction -or !$HostId) { throw 'credential action and host ID required' }
    if ($ConfirmInterruptedSave -and $CredentialAction -ne 'authorize-removal') {
      throw 'interrupted save confirmation is only for authorizing removal'
    }
    if ($CredentialAction -in @('prepare', 'created')) {
      $stage = 'portable-process-not-live'
      $proofPath = Join-Path $run 'evidence\electron.json'
      Assert-PlainPath $proofPath
      $proof = Get-Content -Raw -LiteralPath $proofPath | ConvertFrom-Json
      $proofPid = [int]$proof.pid
      $process = Get-CimInstance Win32_Process -Filter "ProcessId=$proofPid"
      if (!$process -or $proof.owner -ne $sid -or $process.ExecutablePath -ne $proof.executable -or
          $process.CreationDate.ToUniversalTime().ToString('o') -ne $proof.started) { throw 'Portable main is not live' }
      $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid
      if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $sid) { throw 'Portable owner changed' }
      $stage = 'invalid-credential-receipt'
      Invoke-Evidence credential $run $sid $CredentialAction $HostId
    } else {
      if (!$ConfirmPlan) { throw 'credential cleanup needs the reviewed plan SHA-256' }
      $credentialArgs = @($CredentialAction, $HostId, $ConfirmPlan)
      if ($ConfirmInterruptedSave) { $credentialArgs += 'confirmed-interrupted-save' }
      Invoke-Evidence credential $run $sid @credentialArgs
    }
    exit 0
  }
  if ($Command -eq 'ssh') {
    $stage = 'ssh-stand-blocked'
    if (!$SshAction) { throw 'invalid-ssh-arguments' }
    & $node --disable-warning=ExperimentalWarning (Join-Path $PSScriptRoot 'ssh\stand.mjs') $SshAction $run $sid
    if ($LASTEXITCODE -ne 0) { throw 'ssh-stand-blocked' }
    exit 0
  }
  $stage = 'working-instance-must-be-closed'
  if (Get-CimInstance Win32_Process -Filter "Name='LucidSSH.exe' OR Name='electron.exe' OR Name LIKE 'LucidSSH-Portable-%'") {
    throw 'close other LucidSSH or Electron executables before smoke'
  }
  $stage = 'interactive-session-required'
  $sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
  if ($sessionId -eq 0 -or ![Environment]::UserInteractive) { throw 'interactive desktop required' }
  Add-Type -Path (Join-Path $PSScriptRoot 'windows-job.cs')
  $stage = 'launch-preflight'
  if ($CheckLock -and $Mode -ne 'unpacked') { throw 'lock scenario requires unpacked Windows production' }
  $runtimeBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($runtimeJson))
  $artifactArg = if ($Artifact) { $Artifact } else { '-' }
  $shaArg = if ($Sha256) { $Sha256 } else { '-' }
  $asarArg = if ($AsarSha256) { $AsarSha256 } else { '-' }
  $prepareArgs = @($Mode, $artifactArg, $shaArg, $asarArg, $runtimeBase64)
  if ($ChromiumLog) { $prepareArgs += 'chromium-log' }
  $launch = Invoke-Evidence prepare $run $sid @prepareArgs | ConvertFrom-Json
  $prepared = $true
  if ($Mode -eq 'dev') {
    $workToolchain = Join-Path $run 'volatile\work\scripts\qa\toolchain.ps1'
    Assert-PlainPath $workToolchain
    $guard = & $powershell -NoProfile -File $workToolchain guard
    if ($LASTEXITCODE -ne 0) { throw 'Electron ABI guard failed' }
    $probe = @($guard -match '^toolchain: Electron-ABI probe OK: \{')
    if ($probe.Count -ne 1) { throw 'missing Electron ABI evidence' }
    $abi = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($probe[0].Substring('toolchain: Electron-ABI probe OK: '.Length)))
    Invoke-Evidence abi $run $sid $abi
  }
  $job = [QaJob]::new()
  $exe = $launch.executable
  $arguments = @($launch.flag)
  if ($launch.chromiumLog) { $arguments += @('--enable-logging=file', "--log-file=$($launch.chromiumLog)") }
  $savedPath = $env:PATH
  $savedTemp = $env:TEMP
  $savedTmp = $env:TMP
  if ($Mode -eq 'dev') {
    $exe = $node
    $runtimeHome = Split-Path $node -Parent
    $arguments = @((Join-Path $runtimeHome 'node_modules\npm\bin\npm-cli.js'), 'run', 'dev', '--', '--', $launch.flag)
  }
  if ((Invoke-Evidence hash $launch.executable) -ne $launch.artifactHash) { throw 'artifact changed' }
  $stage = 'process-start-failed'
  try {
    $env:TEMP = $launch.temp
    $env:TMP = $launch.temp
    if ($Mode -eq 'dev') { $env:PATH = "$runtimeHome;$savedPath" }
    $null = $job.Start($exe, $launch.work, [string[]]$arguments)
  } finally {
    $env:PATH = $savedPath
    $env:TEMP = $savedTemp
    $env:TMP = $savedTmp
  }
  $stage = 'electron-identity-or-profile-mismatch'
  $deadline = [DateTime]::UtcNow.AddSeconds(60)
  $main = $null
  do {
    $main = Get-MainProcess $job $launch $sessionId $sid
    if ($main -and (Test-ProcessEvidence $main 'main')) { break }
    Start-Sleep -Milliseconds 250
    if (!$job.Pids().Length -or [DateTime]::UtcNow -ge $deadline) { throw 'Electron proof missing' }
  } while ($true)
  $stage = 'protected-files-changed'
  if ($CheckLock) { Invoke-Evidence snapshot $run $sid pre-lock }
  $stage = 'electron-exited-before-ready'
  $stillMain = Get-MainProcess $job $launch $sessionId $sid $main.ProcessId
  if (!$stillMain -or $stillMain.CreationDate -ne $main.CreationDate) { throw 'main process changed' }
  if ($CheckLock) {
    $stage = 'single-instance-lock-not-confirmed'
    $firstPid = $main.ProcessId
    $null = Read-Host 'Minimize the synthetic LucidSSH window and press Enter'
    $repeat = $job.Start($exe, $launch.work, [string[]]@($launch.flag))
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    while ($repeat -in $job.Pids() -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
    if ($repeat -in $job.Pids() -or $firstPid -notin $job.Pids() -or
        (Read-Host 'Did the first window regain focus? Type FOCUSED to confirm') -cne 'FOCUSED') {
      throw 'same-profile focus not confirmed'
    }
    $peerFlag = Invoke-Evidence lock-peer $run $sid
    $peerPid = $job.Start($exe, $launch.work, [string[]]@($peerFlag))
    $peerLaunch = $launch | Select-Object *
    $peerLaunch.flag = $peerFlag
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
      $peer = Get-MainProcess $job $peerLaunch $sessionId $sid $peerPid
      if ($peer -and (Test-ProcessEvidence $peer 'peer')) { break }
      Start-Sleep -Milliseconds 250
      if ($peerPid -notin $job.Pids() -or [DateTime]::UtcNow -ge $deadline) { throw 'peer did not start independently' }
    } while ($true)
    if ($firstPid -notin $job.Pids() -or (Read-Host 'Are there two independent windows? Type TWO to confirm') -cne 'TWO') {
      throw 'different-profile independence not confirmed'
    }
  }
  $stage = 'protected-files-changed'
  Invoke-Evidence snapshot $run $sid ready
  $stage = 'running'
  $readyReason = if ($CheckLock) { 'two-synthetic-lock-profiles-observed' } else { 'process-and-paths-observed' }
  Invoke-Evidence status $run $sid READY $readyReason 0
  Write-Host "READY: $run (close the LucidSSH window when finished)"
  $mainHandle = [Diagnostics.Process]::GetProcessById($main.ProcessId)
  $null = $mainHandle.Handle
  try {
    if ($mainHandle.Id -notin $job.Pids()) { throw 'Electron exited before observation' }
    $mainHandle.WaitForExit()
    if ($mainHandle.ExitCode -ne 0) { $stage = 'electron-exit-failed'; throw 'Electron exited with failure' }
  } finally { $mainHandle.Dispose() }
  $stage = 'stopping-qa-job'
  $job.Stop()
  while ($job.Pids().Length) { Start-Sleep -Milliseconds 50 }
  $job.Dispose()
  $job = $null
  $stage = 'protected-files-changed'
  $prepared = $false
  Invoke-Evidence finish $run $sid
  Invoke-Evidence status $run $sid STOPPED qa-job-stopped 0
} catch {
  if ($job) {
    try {
      $job.Stop()
      while ($job.Pids().Length) { Start-Sleep -Milliseconds 50 }
    } catch { $prepared = $false }
    finally { $job.Dispose() }
  }
  if ($prepared) { try { Invoke-Evidence finish $run $sid } catch { } }
  if ($run -and $node -and $Command -in @('smoke','cleanup')) {
    $status = if ($Command -eq 'cleanup') { 'CLEANUP-BLOCKED' } else { 'BLOCKED' }
    try { Invoke-Evidence status $run $sid $status $stage 1 } catch { }
  }
  [Console]::Error.WriteLine('{"status":"BLOCKED","reason":"' + $stage + '"}')
  exit 1
} finally {
  if ($job) { $job.Dispose() }
}
