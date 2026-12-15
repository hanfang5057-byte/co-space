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

# Return $true when a path below the user profile has no symbolic link and its type fits.
function Test-SafeSkillPath {
  param([string]$LiteralPath, [ValidateSet('Directory', 'File')][string]$Kind)
  $profileRoot = $env:USERPROFILE.TrimEnd([char]'\')
  $prefix = $profileRoot + '\'
  if (-not $LiteralPath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
    return $false
  }
  $relative = $LiteralPath.Substring($prefix.Length)
  $parts = @($relative -split '[\\/]' | Where-Object { $_ })
  if (-not $parts.Count) { return $false }
  $current = $profileRoot
  for ($index = 0; $index -lt $parts.Count; $index += 1) {
    $current = Join-Path $current $parts[$index]
    $item = $null
    try {
      $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
    }
    catch {
      $item = $null
    }
    if ($null -eq $item) { continue }
    if ($item.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { return $false }
    $last = $index -eq ($parts.Count - 1)
    if (-not $last) {
      if (-not $item.PSIsContainer) { return $false }
    }
    elseif ($Kind -eq 'Directory') {
      if (-not $item.PSIsContainer) { return $false }
    }
    elseif ($item.PSIsContainer) {
      return $false
    }
  }
  return $true
}

# Return the recorded digest only when the marker has the expected shape.
function Read-SkillMarkerDigest {
  param([string]$MarkerPath)
  try {
    $raw = Get-Content -LiteralPath $MarkerPath -Raw -ErrorAction Stop
    $marker = $raw | ConvertFrom-Json -ErrorAction Stop
    if ($null -eq $marker) { return $null }
    $schema = $marker.schema
    $sha = [string]$marker.sha256
    if ($null -eq $schema -or [string]$schema -ne '1') { return $null }
    if ($sha -notmatch '^[a-f0-9]{64}$') { return $null }
    return $sha
  }
  catch {
    return $null
  }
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
    if ((Read-SkillMarkerDigest -MarkerPath $marker) -ne $Digest) {
      throw "The install marker in $Directory could not be verified."
    }
  }
  finally {
    Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
  }
}

# Write a skill through a temporary file beside it, then rename it into place.
function Write-SkillFile {
  param([string]$Source, [string]$Destination, [string]$Digest)
  $temp = Join-Path (Split-Path -Parent $Destination) ('.SKILL.md.' + [Guid]::NewGuid().ToString('N') + '.tmp')
  try {
    Copy-Item -LiteralPath $Source -Destination $temp -ErrorAction Stop
    if ((Get-FileHash -LiteralPath $temp -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Digest) {
      throw 'The skill copy did not match the published digest.'
    }
    Move-Item -LiteralPath $temp -Destination $Destination -Force -ErrorAction Stop
    return $true
  }
  catch {
    return $false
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
      if (-not (Test-SafeSkillPath -LiteralPath $base -Kind Directory)) {
        Write-Warning "Skipped the CoSpace skill for ${agentDir}: the path contains a symbolic link or is not a directory."
        continue
      }
      $destination = Join-Path $base 'skills\cospace-review'
      $existing = Join-Path $destination 'SKILL.md'
      $marker = Join-Path $destination '.cospace-install.json'
      if (-not (Test-SafeSkillPath -LiteralPath $destination -Kind Directory)) {
        Write-Warning "Skipped the CoSpace skill for ${agentDir}: the path contains a symbolic link or is not a directory."
        continue
      }
      if (-not (Test-SafeSkillPath -LiteralPath $existing -Kind File)) {
        Write-Warning "Skipped the CoSpace skill for ${agentDir}: the skill file is a symbolic link or not a regular file."
        continue
      }
      if (-not (Test-SafeSkillPath -LiteralPath $marker -Kind File)) {
        Write-Warning "Skipped the CoSpace skill for ${agentDir}: the install marker is a symbolic link or not a regular file."
        continue
      }
      if (-not (Test-Path -LiteralPath $destination -PathType Container)) {
        try {
          New-Item -ItemType Directory -Path $destination -Force -ErrorAction Stop | Out-Null
        }
        catch {
          Write-Warning "Could not create the CoSpace skill directory for ${agentDir}."
          continue
        }
      }
      if (-not (Test-Path -LiteralPath $existing -PathType Leaf)) {
        if (Test-Path -LiteralPath $marker -PathType Leaf) {
          Write-Warning "Kept the existing CoSpace skill for ${agentDir}: its install marker is present but SKILL.md is missing; the existing skill was left unchanged."
          continue
        }
        if (-not (Write-SkillFile -Source $skillTemp -Destination $existing -Digest $actual)) {
          Write-Warning "Could not install the CoSpace skill for ${agentDir}: the file could not be written."
          continue
        }
        try { Write-SkillMarker -Directory $destination -Digest $actual }
        catch { Write-Warning "Could not record the CoSpace skill marker in $destination" }
        Write-Output "  Installed the CoSpace skill for $agentDir"
        continue
      }
      try {
        $existingHash = (Get-FileHash -LiteralPath $existing -Algorithm SHA256).Hash.ToLowerInvariant()
      }
      catch {
        Write-Warning "Could not read the existing CoSpace skill for ${agentDir}; the existing skill was left unchanged."
        continue
      }
      if ($existingHash -eq $actual) {
        $recorded = Read-SkillMarkerDigest -MarkerPath $marker
        if ($recorded -ne $actual) {
          try { Write-SkillMarker -Directory $destination -Digest $actual }
          catch { Write-Warning "Could not record the CoSpace skill marker in $destination" }
        }
        Write-Output "  CoSpace skill is current for $agentDir"
        continue
      }
      $recorded = Read-SkillMarkerDigest -MarkerPath $marker
      if (-not $recorded -or $recorded -ne $existingHash) {
        Write-Warning "Kept the existing CoSpace skill for ${agentDir}: it was edited or its install marker is missing or invalid; the existing skill was left unchanged."
        continue
      }
      $stamp = Get-Date -Format 'yyyyMMddTHHmmss'
      $suffix = [Guid]::NewGuid().ToString('N').Substring(0, 8)
      $backup = Join-Path $destination ".SKILL.md.cospace-bak.$stamp.$suffix"
      try {
        Copy-Item -LiteralPath $existing -Destination $backup -ErrorAction Stop
        if ((Get-FileHash -LiteralPath $backup -Algorithm SHA256).Hash.ToLowerInvariant() -ne $existingHash) {
          throw 'The skill backup did not match the existing file.'
        }
      }
      catch {
        Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue
        Write-Warning "Kept the existing CoSpace skill for ${agentDir}: a backup could not be verified; the existing skill was left unchanged."
        continue
      }
      Write-Output "  Kept the previous skill at $backup"
      if (-not (Write-SkillFile -Source $skillTemp -Destination $existing -Digest $actual)) {
        Write-Warning "Kept the existing CoSpace skill for ${agentDir}: the replacement could not be written; the existing skill was left unchanged."
        continue
      }
      try {
        Write-SkillMarker -Directory $destination -Digest $actual
        Write-Output "  Installed the CoSpace skill for $agentDir"
      }
      catch {
        Write-Warning "Installed the CoSpace skill for $agentDir, but could not record its install marker."
      }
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
The MCP configuration printed above is not installed automatically; the assistant's MCP entry is still unconfigured, and this installer does not modify an existing mcp.json.
Next steps:
  1. Merge the MCP configuration printed above into your assistant, keeping other servers.
  2. Restart the assistant.
  3. Open the CoSpace popup and confirm the bridge is connected.

Rebuild a managed registration: & "$env:LOCALAPPDATA\CoSpace\companion\bin\cospace-companion.exe" install-host --extension-id <id>
Troubleshoot with: & "$env:LOCALAPPDATA\CoSpace\companion\bin\cospace-companion.exe" doctor
'@
