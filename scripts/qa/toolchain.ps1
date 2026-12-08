# LucidSSH portable QA toolchain for Windows (spec: .scratch/qa-infrastructure/spec.md, Q3).
#
# Pins and reuses an official Node.js runtime: verifies the signed SHASUMS256
# manifest (Node.js release-manager keys) and the archive SHA-256 before any
# dependency operation, and runs commands with a child-process-only PATH.
# Never touches the system Node, shell profiles, global npm config or the
# machine PATH. Regulations: private/QA_Workflow.md.
#
# Usage (PowerShell does not pass a literal `--`, so no separator here):
#   toolchain.ps1 [-NodeVersion <version>] ensure                     verify/prepare the cache, print runtime info
#   toolchain.ps1 [-NodeVersion <version>] run <cmd> [args...]        ensure + run <cmd> with the QA runtime on PATH
#   toolchain.ps1 [-NodeVersion <version>] test [vitest args...]      rebuild:test -> vitest -> rebuild:app, with live ABI probes
#   toolchain.ps1 [-NodeVersion <version>] guard                      block dev/dist unless the natives match the Electron ABI
[CmdletBinding()]
param(
  [Parameter(Position = 0, Mandatory = $true)]
  [ValidateSet('ensure', 'run', 'test', 'guard')]
  [string]$Command,

  [Parameter(Position = 1, ValueFromRemainingArguments = $true)]
  [string[]]$Rest = @(),

  [ValidateSet('22.23.5', '22.23.4')]
  [string]$NodeVersion = '22.23.5' # the agreed QA pair; 22.23.4 is the explicit reproduction choice, no silent fallback
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$ExpectedNpmVersion = '10.9.9'
# Active Node.js release-manager keys (https://github.com/nodejs/release-keys, checked 2026-12).
# Adding a key is a conscious edit here, cross-checked against that repo.
$ReleaseKeyFingerprints = @(
  '5BE8A3F6C8A5C01D106C0AD820B1A390B168D356',
  'DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7',
  'CC68F5A3106FF448322E48ED27F5E38D5B0A215F',
  '890C08DB8579162FEE0DF9DB8BEAB4DFCF555EF4',
  'C82FA3AE1CBEDC6BE46B9360C43CEC45C17AB93C',
  '108F52B48DB57BB0CC439B2997B01419BD92F80A',
  '655F3B5C1FB3FA8D1A0CA6BDE4A7D232B936D2FD',
  'A363A499291CBBC940DD62E41F10027AF002F8B0'
)
$KeysBaseUrl = 'https://raw.githubusercontent.com/nodejs/release-keys/main/keys'
$DistBaseUrl = 'https://nodejs.org/dist'
# Live ABI probes: load the native modules and run a real query (spec Q3/acceptance).
# JS uses single quotes only: PS 5.1 mangles embedded double quotes in native arguments.
$NodeProbeJs = 'const db=require(''better-sqlite3'')('':memory:'');db.exec(''CREATE TABLE t(a)'');db.prepare(''INSERT INTO t VALUES (?)'').run(1);require(''keytar'');console.log(JSON.stringify({runtime:''node'',version:process.version,modules:process.versions.modules,napi:process.versions.napi}))'
$ElectronProbeJs = 'const db=require(''better-sqlite3'')('':memory:'');db.exec(''CREATE TABLE t(a)'');db.prepare(''INSERT INTO t VALUES (?)'').run(1);require(''keytar'');console.log(JSON.stringify({runtime:''electron'',electron:process.versions.electron,modules:process.versions.modules,napi:process.versions.napi}))'

function Die([string]$Message) { Write-Host "toolchain: ERROR: $Message" -ForegroundColor Red; exit 1 }
function Info([string]$Message) { Write-Host "toolchain: $Message" }

$RepoRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
$CacheRoot = if ($env:LUCIDSSH_QA_TOOLCHAIN_ROOT) { $env:LUCIDSSH_QA_TOOLCHAIN_ROOT } else { Join-Path $env:LOCALAPPDATA 'LucidSSH-QA\toolchain' }
$VersionDir = Join-Path $CacheRoot $NodeVersion
$RuntimeDir = Join-Path $VersionDir 'win-x64' # archive + unpacked runtime + toolchain.json
$RuntimeHome = Join-Path $RuntimeDir "node-v$NodeVersion-win-x64"
$Archive = "node-v$NodeVersion-win-x64.zip"
$Marker = Join-Path $RuntimeDir 'toolchain.json'
$GnupgDir = Join-Path $CacheRoot 'gnupg' # QA-local keyring; the user keyring is never touched

# @() everywhere: a one-element slice unrolls to a String, which breaks splatting.
if ($Rest.Count -gt 0 -and $Rest[0] -eq '--') { $Rest = @(if ($Rest.Count -gt 1) { $Rest[1..($Rest.Count - 1)] }) }

function Get-Gpg {
  $gpg = Get-Command gpg -ErrorAction SilentlyContinue
  if ($gpg) { return $gpg.Source }
  $gitGpg = Join-Path $env:ProgramFiles 'Git\usr\bin\gpg.exe'
  if (Test-Path $gitGpg) { return $gitGpg }
  Die 'gpg is required to verify the signed manifest; a new cache is not activated without it'
}

function Invoke-Fetch([string]$Url, [string]$OutFile) {
  try { Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing }
  catch { Die "download failed: $Url - $($_.Exception.Message)" }
}

function Get-Sha256([string]$Path) { (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant() }

function Invoke-Native([string]$Exe, [string[]]$Arguments) {
  & $Exe @Arguments
  if ($LASTEXITCODE -ne 0) { Die "command failed ($LASTEXITCODE): $Exe $($Arguments -join ' ')" }
}

function Get-NodeField([string]$NodeExe, [string]$Expression) {
  $ErrorActionPreference = 'Continue' # native stderr must not throw under Stop
  $value = & $NodeExe -p $Expression 2>$null
  if ($LASTEXITCODE -ne 0) { Die "runtime probe failed: $NodeExe -p $Expression" }
  return ($value | Out-String).Trim()
}

# Prints the measured runtime facts; fails if the runtime is not the pinned one.
function Assert-Runtime([string]$HomeDir) {
  $nodeExe = Join-Path $HomeDir 'node.exe'
  if (-not (Test-Path $nodeExe)) { Die "runtime binary missing: $nodeExe" }
  $version = Get-NodeField $nodeExe 'process.version'
  if ($version -ne "v$NodeVersion") { Die "wrong runtime: $nodeExe is $version, expected v$NodeVersion" }
  $execPath = Get-NodeField $nodeExe 'process.execPath'
  if (-not ([IO.Path]::GetFullPath($execPath) -ieq [IO.Path]::GetFullPath($nodeExe))) { Die "unexpected execPath: $execPath" }
  $platform = Get-NodeField $nodeExe 'process.platform'
  $arch = Get-NodeField $nodeExe 'process.arch'
  if ("$platform/$arch" -ne 'win32/x64') { Die "wrong runtime platform: $platform/$arch" }
  $npmCmd = Join-Path $HomeDir 'npm.cmd'
  if (-not (Test-Path $npmCmd)) { Die "npm missing in the cache: $npmCmd" }
  $npmVersion = (& $npmCmd --version | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or $npmVersion -ne $ExpectedNpmVersion) { Die "wrong npm: $npmVersion, expected $ExpectedNpmVersion" }
  $modules = Get-NodeField $nodeExe 'process.versions.modules'
  $napi = Get-NodeField $nodeExe 'process.versions.napi'
  Info ("runtime {{""node"":""{0}"",""npm"":""{1}"",""platform"":""{2}"",""arch"":""{3}"",""modules"":""{4}"",""napi"":""{5}"",""execPath"":""{6}""}}" -f $version, $npmVersion, $platform, $arch, $modules, $napi, $execPath)
}

function Import-ReleaseKeys([string]$Gpg, [string]$TempDir) {
  $ErrorActionPreference = 'Continue' # gpg reports progress on stderr
  if (-not (Test-Path $GnupgDir)) { New-Item -ItemType Directory -Path $GnupgDir -Force | Out-Null }
  $homedir = $GnupgDir -replace '\\', '/'
  foreach ($fp in $ReleaseKeyFingerprints) {
    & $Gpg --homedir $homedir --batch --list-keys $fp 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) {
      $keyFile = Join-Path $TempDir "$fp.asc"
      Invoke-Fetch "$KeysBaseUrl/$fp.asc" $keyFile
      # Git's msys gpg exits 2 on a fresh keyring (gpg-agent start fails) even when
      # the import succeeded, so success is verified by listing the key afterwards.
      & $Gpg --homedir $homedir --batch --yes --import $keyFile 2>$null | Out-Null
      & $Gpg --homedir $homedir --batch --list-keys $fp 2>$null | Out-Null
      if ($LASTEXITCODE -ne 0) { Die "failed to import release key $fp" }
    }
  }
}

# Returns the signer fingerprint when the manifest signature is from a pinned release manager.
function Get-ManifestSigner([string]$Gpg, [string]$SigFile, [string]$ManifestFile) {
  $ErrorActionPreference = 'Continue' # gpg reports progress on stderr
  $homedir = $GnupgDir -replace '\\', '/'
  # VALIDSIG is emitted only for a cryptographically valid signature; the exit code
  # is not trusted here (msys gpg-agent quirks), the status output is.
  $status = & $Gpg --homedir $homedir --batch --status-fd 1 --verify $SigFile $ManifestFile 2>$null
  $validsig = $status | Where-Object { $_ -match '^\[GNUPG:\] VALIDSIG ' } | Select-Object -First 1
  if (-not $validsig) { return $null }
  $fields = $validsig -split '\s+'
  $signer = $fields[2]
  $primary = if ($fields.Count -ge 12) { $fields[11] } else { '' } # set when a subkey signed
  foreach ($fp in $ReleaseKeyFingerprints) {
    if ($signer -eq $fp -or $primary -eq $fp) { return $fp }
  }
  return $null
}

# Downloads, verifies and unpacks a fresh cache into a temporary sibling dir,
# then moves it into place. A partial cache never appears at the final path.
function Install-Pin {
  $gpg = Get-Gpg
  New-Item -ItemType Directory -Path $VersionDir -Force | Out-Null
  $tmp = Join-Path $VersionDir ".pin-$PID-$([Guid]::NewGuid().ToString('N').Substring(0, 8))"
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $manifest = Join-Path $tmp 'SHASUMS256.txt'
    Info "pinning Node.js $NodeVersion`: downloading the signed manifest"
    Invoke-Fetch "$DistBaseUrl/v$NodeVersion/SHASUMS256.txt" $manifest
    Invoke-Fetch "$DistBaseUrl/v$NodeVersion/SHASUMS256.txt.sig" "$manifest.sig"
    Import-ReleaseKeys $gpg $tmp
    $signer = Get-ManifestSigner $gpg "$manifest.sig" $manifest
    if (-not $signer) { Die 'manifest signature is not from a pinned Node.js release manager; the new cache is not activated' }
    Info "manifest signature OK (key $signer)"
    $expected = $null
    foreach ($line in (Get-Content $manifest)) {
      $parts = $line -split '\s+', 2
      if ($parts.Count -eq 2 -and ($parts[1] -eq $Archive -or $parts[1] -eq "*$Archive")) {
        if ($expected) { Die "no unique SHA-256 for $Archive in the manifest" }
        $expected = $parts[0].ToLowerInvariant()
      }
    }
    if (-not $expected) { Die "no SHA-256 for $Archive in the manifest" }
    Info "downloading $Archive"
    Invoke-Fetch "$DistBaseUrl/v$NodeVersion/$Archive" (Join-Path $tmp $Archive)
    $actual = Get-Sha256 (Join-Path $tmp $Archive)
    if ($actual -ne $expected) { Die "SHA-256 mismatch for $Archive ($actual); the archive is not activated" }
    Info "SHA-256 OK: $expected"
    Expand-Archive -Path (Join-Path $tmp $Archive) -DestinationPath $tmp
    Assert-Runtime (Join-Path $tmp "node-v$NodeVersion-win-x64")
    $nodeExe = Join-Path $tmp "node-v$NodeVersion-win-x64\node.exe"
    [ordered]@{
      nodeVersion       = $NodeVersion
      npmVersion        = $ExpectedNpmVersion
      platform          = 'win32'
      arch              = 'x64'
      archive           = $Archive
      archiveSha256     = $expected
      archiveUrl        = "$DistBaseUrl/v$NodeVersion/$Archive"
      manifestUrl       = "$DistBaseUrl/v$NodeVersion/SHASUMS256.txt"
      signerFingerprint = $signer
      pinnedAtUtc       = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
      nodeModules       = Get-NodeField $nodeExe 'process.versions.modules'
      nodeNapi          = Get-NodeField $nodeExe 'process.versions.napi'
    } | ConvertTo-Json | Set-Content -Path (Join-Path $tmp 'toolchain.json') -Encoding utf8
    if (Test-Path $RuntimeDir) { Die "cache path appeared during pinning: $RuntimeDir; refusing to overwrite" }
    Move-Item -Path $tmp -Destination $RuntimeDir
    Info "cache pinned at $RuntimeDir"
  } finally {
    if (Test-Path $tmp) { Remove-Item -Recurse -Force $tmp }
  }
}

function Ensure-Cache {
  if (-not (Test-Path $RuntimeDir)) { Install-Pin; return }
  if (-not (Test-Path $Marker)) { Die "ambiguous cache (no toolchain.json): $RuntimeDir; remove it and re-run ensure" }
  $meta = Get-Content $Marker -Raw | ConvertFrom-Json
  if ($meta.nodeVersion -ne $NodeVersion) { Die "cache version mismatch in $Marker; remove $RuntimeDir and re-run ensure" }
  if ("$($meta.platform)/$($meta.arch)" -ne 'win32/x64') { Die "cache platform mismatch in $Marker" }
  if ($meta.archive -ne $Archive) { Die "cache archive mismatch in $Marker" }
  $archivePath = Join-Path $RuntimeDir $Archive
  if (-not (Test-Path $archivePath)) { Die "cached archive missing: $archivePath; remove $RuntimeDir and re-run ensure" }
  Info 'verifying the cached archive (no download)'
  if ((Get-Sha256 $archivePath) -ne $meta.archiveSha256) { Die "cached archive is corrupted: $archivePath; remove $RuntimeDir and re-run ensure" }
  Assert-Runtime $RuntimeHome
  Info "cache valid, no download: $RuntimeDir"
}

function Enter-QaPath {
  $script:SavedPath = $env:PATH
  $env:PATH = "$RuntimeHome;$env:PATH"
}
function Exit-QaPath { $env:PATH = $script:SavedPath }

function Get-ElectronBin {
  $pathTxt = Join-Path $RepoRoot 'node_modules\electron\path.txt'
  if (-not (Test-Path $pathTxt)) { Die "Electron binary not installed; run: $PSCommandPath run npm run predev" }
  $bin = Join-Path $RepoRoot ('node_modules\electron\dist\' + (Get-Content $pathTxt -Raw).Trim())
  if (-not (Test-Path $bin)) { Die "Electron binary missing: $bin; run: $PSCommandPath run npm run predev" }
  return $bin
}

# Runs the Electron-ABI probe; fails (blocking dev/dist) when the natives do not match.
function Assert-ElectronAbi {
  $ErrorActionPreference = 'Continue' # the probe merges stderr into the captured output
  $bin = Get-ElectronBin
  $env:ELECTRON_RUN_AS_NODE = '1'
  try {
    Push-Location $RepoRoot
    try { $out = & $bin -e $ElectronProbeJs 2>&1 | Out-String } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { Die "native modules do not match the Electron ABI; run: $PSCommandPath test (or: $PSCommandPath run npm run rebuild:app). Probe output: $out" }
    Info "Electron-ABI probe OK: $($out.Trim())"
  } finally {
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  }
}

function Invoke-RestoreApp {
  $npmCmd = Join-Path $RuntimeHome 'npm.cmd'
  Push-Location $RepoRoot
  try { & $npmCmd run rebuild:app } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0) {
    Write-Host 'toolchain: ERROR: ABI RESTORE FAILED - do not run dev/dist from this node_modules; recover with: toolchain.ps1 run npm run rebuild:app' -ForegroundColor Red
    exit 3
  }
}

$script:SavedPath = $env:PATH
Ensure-Cache

switch ($Command) {
  'ensure' { }
  'run' {
    if ($Rest.Count -eq 0) { Die 'run: no command given' }
    Enter-QaPath
    Push-Location $RepoRoot
    try {
      foreach ($c in 'node', 'npm') {
        $resolved = (Get-Command $c -ErrorAction SilentlyContinue)
        if (-not $resolved -or -not $resolved.Source.StartsWith($RuntimeHome, [StringComparison]::OrdinalIgnoreCase)) {
          Die "run: $c resolved outside the cache: $($resolved.Source)"
        }
      }
      $found = Get-Command $Rest[0] -ErrorAction SilentlyContinue
      if (-not $found) { Die "run: command not found: $($Rest[0])" }
      $exe = $found.Source
      # Prefer the .cmd shim over the .ps1 one (npm.ps1 ends with `exit`, which would kill this host).
      if ($exe.EndsWith('.ps1')) {
        $cmdShim = [IO.Path]::ChangeExtension($exe, '.cmd')
        if (Test-Path $cmdShim) { $exe = $cmdShim }
      }
      $cmdArgs = @(if ($Rest.Count -gt 1) { $Rest[1..($Rest.Count - 1)] })
      & $exe @cmdArgs
      $code = $LASTEXITCODE
    } finally { Pop-Location; Exit-QaPath }
    exit $code
  }
  'test' {
    Enter-QaPath
    Push-Location $RepoRoot
    try {
      $npmCmd = Join-Path $RuntimeHome 'npm.cmd'
      Info 'cycle 1/4: npm run rebuild:test'
      & $npmCmd run rebuild:test
      if ($LASTEXITCODE -ne 0) { Invoke-RestoreApp; Die 'rebuild:test failed; Electron ABI restored' }
      Info 'cycle 2/4: live Node-ABI probe + vitest'
      $ErrorActionPreference = 'Continue' # the probe merges stderr into the captured output
      $probe = & (Join-Path $RuntimeHome 'node.exe') -e $NodeProbeJs 2>&1 | Out-String
      if ($LASTEXITCODE -ne 0) { Invoke-RestoreApp; Die "Node-ABI probe failed after rebuild:test; Electron ABI restored. Probe output: $probe" }
      $ErrorActionPreference = 'Stop'
      Info "Node-ABI probe OK: $($probe.Trim())"
      $testArgs = @('test') + $(if ($Rest.Count -gt 0) { @('--') + $Rest } else { @() })
      & $npmCmd @testArgs
      $testRc = $LASTEXITCODE
      Info 'cycle 3/4: npm run rebuild:app (always, even after a failed test)'
      Invoke-RestoreApp
      Info 'cycle 4/4: live Electron-ABI probe'
      Assert-ElectronAbi
      Info "cycle done: vitest exit code $testRc"
      exit $testRc
    } finally { Pop-Location; Exit-QaPath }
  }
  'guard' {
    Assert-ElectronAbi
    Info 'guard OK: native modules match the Electron ABI; dev/dist may run'
  }
}
