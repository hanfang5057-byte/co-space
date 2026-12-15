# CoSpace Companion installer for 64-bit Windows.
#
# Installs the Rust Companion binary and the CoSpace review skill, then registers
# the browser Native Messaging Host for every Chromium-based browser that is
# installed. It needs no Node.js, npm or compiler.
#
# Usage:
#   & ([scriptblock]::Create((Invoke-RestMethod '<site>/install/install.ps1'))) -ExtensionId 'abc...' 
#   .\install.ps1 -ExtensionId abc... [-Browser chrome,edge] [-Version 0.3.4] [-Agent claude-code]
#   .\install.ps1 -Uninstall
#
# Every download is pinned to an explicit version and verified against the
# published SHA-256 sidecar before anything is executed.
param(
  [string[]]$ExtensionId = @(),
  [string]$Browser,
  [string]$Version,
  # Display label for this Agent, forwarded into the printed MCP configuration.
  [string]$Agent,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$siteBase = $env:COSPACE_SITE_BASE
if (-not $siteBase) { $siteBase = '__COSPACE_SITE_BASE__' }
if ($siteBase -eq '__COSPACE_SITE_BASE__') { $siteBase = 'https://cospace.hakov.cn' }
$siteBase = $siteBase.TrimEnd('/')
$downloadBase = "$siteBase/downloads/browser-companion"

if (-not [Environment]::Is64BitOperatingSystem) {
  throw 'CoSpace Companion currently supports 64-bit Windows only.'
}

$installRoot = Join-Path $env:LOCALAPPDATA 'CoSpace\companion'
$binPath = Join-Path $installRoot 'bin\cospace-companion.exe'

if ($Uninstall) {
  if (-not (Test-Path -LiteralPath $installRoot -PathType Container)) {
    Write-Output 'No CoSpace Companion installation was found; nothing to remove.'
    exit 0
  }
  $uninstallBinary = $null
  if (Test-Path -LiteralPath $binPath -PathType Leaf) {
    $uninstallBinary = $binPath
  } else {
    $versions = Join-Path $installRoot 'versions'
    if (Test-Path -LiteralPath $versions -PathType Container) {
      $uninstallBinary = Get-ChildItem -LiteralPath $versions -Directory |
        Sort-Object Name -Descending |
        ForEach-Object { Join-Path $_.FullName 'cospace-companion.exe' } |
        Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } |
        Select-Object -First 1
    }
  }
  if (-not $uninstallBinary) {
    Write-Error 'CoSpace Companion files remain, but the executable entry is missing; browser registrations were not changed. Inspect and restore the installation, or remove the browser registrations manually, then retry uninstall.' -ErrorAction Continue
    exit 1
  }
  if ($Browser) {
    & $uninstallBinary uninstall-host --browser $Browser
  } else {
    & $uninstallBinary uninstall-host
  }
  $uninstallStatus = $LASTEXITCODE
  if ($uninstallStatus -ne 0) {
    Write-Error "CoSpace Companion was not fully removed; $installRoot was kept for retry." -ErrorAction Continue
    exit $uninstallStatus
  }
  if ($Browser -and $Browser -ne 'all') {
    Write-Output "CoSpace Companion is kept at $installRoot because other browser registrations may still use it. Run this script without -Browser to remove it completely."
    exit 0
  }
  Remove-Item -LiteralPath $installRoot -Recurse -Force
  Write-Output 'CoSpace Companion removed. Your documents stay in the browser extension.'
  exit 0
}

function Get-File([string]$Url, [string]$Destination) {
  for ($attempt = 1; $attempt -le 3; $attempt++) {
    try {
      Invoke-WebRequest -UseBasicParsing -TimeoutSec 180 -Uri $Url -OutFile $Destination
      return
    }
    catch {
      if ($attempt -eq 3) {
        throw "Could not download $Url. Check the network connection and try again."
      }
      Start-Sleep -Seconds 2
    }
  }
}

$versionValue = $Version
if (-not $versionValue) {
  $latestFile = Join-Path ([IO.Path]::GetTempPath()) ('cospace-latest-' + [Guid]::NewGuid().ToString('N'))
  Get-File "$downloadBase/latest.txt" $latestFile
  $versionValue = (Get-Content -LiteralPath $latestFile -Raw).Trim()
  Remove-Item -LiteralPath $latestFile -Force -ErrorAction SilentlyContinue
}
if ($versionValue -notmatch '^\d+\.\d+\.\d+$') {
  throw "The published version '$versionValue' is not a stable release."
}

$archive = 'cospace-companion-windows-x64.zip'
$versionRoot = Join-Path $installRoot "versions/$versionValue"
$temp = Join-Path ([IO.Path]::GetTempPath()) ('cospace-install-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp | Out-Null
try {
  $zip = Join-Path $temp $archive
  $checksumFile = Join-Path $temp "$archive.sha256"
  Get-File "$downloadBase/$versionValue/$archive" $zip
  Get-File "$downloadBase/$versionValue/$archive.sha256" $checksumFile
  $expected = ((Get-Content -LiteralPath $checksumFile -TotalCount 1) -split '\s+')[0].ToLowerInvariant()
  $actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
  if (-not $expected) { throw "The checksum file for $archive is empty." }
  if ($expected -ne $actual) {
    throw "Checksum mismatch for $archive; the download was rejected."
  }
  $stage = Join-Path $temp 'stage'
  Expand-Archive -LiteralPath $zip -DestinationPath $stage
  $candidate = Join-Path $stage 'cospace-companion.exe'
  if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) {
    throw 'The archive did not contain cospace-companion.exe.'
  }
  New-Item -ItemType Directory -Path $versionRoot -Force | Out-Null
  $targetBin = Join-Path $versionRoot 'cospace-companion.exe'
  New-Item -ItemType Directory -Path (Split-Path $binPath) -Force | Out-Null
  $journal = Join-Path $installRoot ('.install-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $journal | Out-Null
  $changes = @()
  $residual = @()
  try {
    foreach ($destination in @($targetBin, $binPath)) {
      $next = Join-Path $journal 'next.exe'
      $backup = Join-Path $journal ("previous-" + $changes.Count)
      Copy-Item -LiteralPath $candidate -Destination $next
      if (Test-Path -LiteralPath $destination) {
        [IO.File]::Replace($next, $destination, $backup)
      } else {
        [IO.File]::Move($next, $destination)
      }
      $changes = @(@{ Path = $destination; Backup = $backup }) + $changes
    }
    $hostArgs = @('install-host')
    if ($Browser) { $hostArgs += @('--browser', $Browser) }
    foreach ($id in $ExtensionId) { $hostArgs += @('--extension-id', $id) }
    if ($Agent) { $hostArgs += @('--agent', $Agent) }
    Write-Output ''
    & $binPath @hostArgs
    if ($LASTEXITCODE -ne 0) { throw 'Browser registration failed.' }
  } catch {
    $failure = $_
    foreach ($change in $changes) {
      try {
        if (Test-Path -LiteralPath $change.Backup) {
          [IO.File]::Replace($change.Backup, $change.Path, $null)
        } else {
          [IO.File]::Delete($change.Path)
        }
      } catch { $residual += $change.Path }
    }
    if ($residual.Count) { throw "Rollback incomplete: $residual; backups: $journal; Skill not run" }
    throw "$failure Binary and entry rolled back; Skill not run"
  } finally {
    if (-not $residual.Count) { Remove-Item -LiteralPath $journal -Recurse -Force -ErrorAction SilentlyContinue }
  }
} finally {
  Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}

# Record which bytes CoSpace installed, in the same marker format the Companion writes.
function Write-SkillMarker {
  param([string]$Directory, [string]$Digest)
  $marker = Join-Path $Directory '.cospace-install.json'
  $temp = Join-Path $Directory ('.cospace-install.json.' + [Guid]::NewGuid().ToString('N') + '.tmp')
  try {
    Set-Content -LiteralPath $temp -NoNewline -Encoding ascii `
      -Value "{`n  `"schema`": 1,`n  `"sha256`": `"$Digest`"`n}`n"
    Move-Item -LiteralPath $temp -Destination $marker -Force
  }
  finally {
    Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
  }
}

function Install-Skill {
  $skillUrl = "$downloadBase/$versionValue/skills/cospace-review/SKILL.md"
  $skillTemp = Join-Path ([IO.Path]::GetTempPath()) ('cospace-skill-' + [Guid]::NewGuid().ToString('N'))
  try {
    Get-File $skillUrl $skillTemp
    Get-File "$skillUrl.sha256" "$skillTemp.sha256"
    $expected = ((Get-Content -LiteralPath "$skillTemp.sha256" -TotalCount 1) -split '\s+')[0].ToLowerInvariant()
    $actual = (Get-FileHash -LiteralPath $skillTemp -Algorithm SHA256).Hash.ToLowerInvariant()
    if (-not $expected -or $expected -ne $actual) {
      Write-Warning 'Skipped the CoSpace skill: checksum mismatch.'
      return
    }
    foreach ($agentDir in @('.claude', '.cursor', '.agents', '.workbuddy', '.gemini', '.copilot', '.codeium', '.config\opencode')) {
      $base = Join-Path $env:USERPROFILE $agentDir
      if (-not (Test-Path -LiteralPath $base -PathType Container)) { continue }
      $destination = Join-Path $base 'skills\cospace-review'
      New-Item -ItemType Directory -Path $destination -Force | Out-Null
      $existing = Join-Path $destination 'SKILL.md'
      if (Test-Path -LiteralPath $existing -PathType Leaf) {
        $existingHash = (Get-FileHash -LiteralPath $existing -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($existingHash -eq $actual) {
          try { Write-SkillMarker -Directory $destination -Digest $existingHash }
          catch { Write-Warning "Could not record the CoSpace skill marker in $destination" }
          Write-Output "  CoSpace skill is current for $agentDir"
          continue
        }
        # CoSpace owns this file and a stale skill changes what the Agent does, so it is
        # replaced; the previous text stays beside it and is never deleted.
        $stamp = Get-Date -Format 'yyyyMMddTHHmmss'
        $suffix = [Guid]::NewGuid().ToString('N').Substring(0, 8)
        $backup = Join-Path $destination ".SKILL.md.cospace-bak.$stamp.$suffix"
        Copy-Item -LiteralPath $existing -Destination $backup -Force
        Write-Output "  Kept the previous skill at $backup"
      }
      Copy-Item -LiteralPath $skillTemp -Destination $existing -Force
      try { Write-SkillMarker -Directory $destination -Digest $actual }
      catch { Write-Warning "Could not record the CoSpace skill marker in $destination" }
      Write-Output "  Installed the CoSpace skill for $agentDir"
    }
  }
  finally {
    Remove-Item -LiteralPath $skillTemp -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath "$skillTemp.sha256" -Force -ErrorAction SilentlyContinue
  }
}

Write-Output ''
Write-Output "Companion $versionValue is installed at $binPath"
Install-Skill
Write-Output ''
Write-Output @'
Next steps:
  1. Merge the MCP configuration printed above into your assistant, keeping other servers.
  2. Restart the assistant.
  3. Open the CoSpace popup and confirm the bridge is connected.

Rebuild a managed registration: & "$env:LOCALAPPDATA\CoSpace\companion\bin\cospace-companion.exe" install-host --extension-id <id>
Troubleshoot with: & "$env:LOCALAPPDATA\CoSpace\companion\bin\cospace-companion.exe" doctor
'@
