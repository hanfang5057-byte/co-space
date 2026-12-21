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
# Use the rendered installer matching the release. The site build authenticates
# the manifest and pins archive and skill digests independently of sidecars.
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

trap {
  if ($Uninstall) {
    [Console]::Error.WriteLine("CoSpace uninstall failed: $($_.Exception.Message)")
  }
  else {
    [Console]::Error.WriteLine("CoSpace install failed: $($_.Exception.Message)")
    [Console]::Error.WriteLine('Companion binary and browser registration were not completed; Skill not run.')
    [Console]::Error.WriteLine('Fix the cause and rerun this installer.')
  }
  exit 1
}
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

function Assert-CompanionArchive([string]$ArchivePath, [string]$BinaryName) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [System.IO.Compression.ZipFile]::OpenRead($ArchivePath)
  try {
    if ($archive.Entries.Count -ne 1) {
      throw "The archive must contain only $BinaryName at its root."
    }
    $entry = $archive.Entries[0]
    if ($entry.FullName -cne $BinaryName -or $entry.FullName.EndsWith('/')) {
      throw "The archive must contain only $BinaryName at its root."
    }
    $attributes = [int64][BitConverter]::ToUInt32([BitConverter]::GetBytes([int]$entry.ExternalAttributes), 0)
    $unixType = ($attributes -shr 16) -band 0xF000
    if (($attributes -band 0x10) -ne 0 -or ($unixType -ne 0 -and $unixType -ne 0x8000)) {
      throw "The archive entry $BinaryName must be a regular file."
    }
    if ($entry.Length -le 0) {
      throw "The archive entry $BinaryName is empty."
    }
  }
  finally {
    $archive.Dispose()
  }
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

function Open-InstallLock {
  param([string]$InstallRoot)
  New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
  $lockPath = Join-Path $InstallRoot '.install.lock'
  try {
    return [IO.File]::Open(
      $lockPath,
      [IO.FileMode]::OpenOrCreate,
      [IO.FileAccess]::ReadWrite,
      [IO.FileShare]::None)
  }
  catch {
    throw 'Another CoSpace installation is already running; wait for it to finish and rerun this installer.'
  }
}

function Get-InstallFileIdentity {
  param([string]$LiteralPath)
  if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) {
    if (-not ('CoSpaceFileIdentity' -as [type])) {
      try {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class CoSpaceFileIdentity
{
    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME
    {
        public uint Low;
        public uint High;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BY_HANDLE_FILE_INFORMATION
    {
        public uint FileAttributes;
        public FILETIME CreationTime;
        public FILETIME LastAccessTime;
        public FILETIME LastWriteTime;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandle(
        SafeFileHandle hFile,
        out BY_HANDLE_FILE_INFORMATION lpFileInformation);

    public static string GetIdentity(string path)
    {
        using (SafeFileHandle handle = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero))
        {
            if (handle.IsInvalid)
            {
                return null;
            }
            BY_HANDLE_FILE_INFORMATION info;
            if (!GetFileInformationByHandle(handle, out info))
            {
                return null;
            }
            return info.VolumeSerialNumber.ToString("x8") + ":" +
                info.FileIndexHigh.ToString("x8") + info.FileIndexLow.ToString("x8");
        }
    }
}
'@ -ErrorAction Stop
      }
      catch {
        return $null
      }
    }
    try {
      $identity = [CoSpaceFileIdentity]::GetIdentity($LiteralPath)
      if ($identity) { return [string]$identity }
    }
    catch {
      return $null
    }
    return $null
  }
  $stat = Get-Command stat -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -eq $stat) { return $null }
  foreach ($format in @(@('-c', '%d:%i'), @('-f', '%d:%i'))) {
    try {
      $output = & $stat.Source $format[0] $format[1] $LiteralPath 2>$null
      $value = ([string]$output).Trim()
      if ($LASTEXITCODE -eq 0 -and $value -match '^\d+:\d+$') {
        return 'unix:' + $value
      }
    }
    catch {
      continue
    }
  }
  return $null
}

function Get-InstallFileState {
  param([string]$LiteralPath)
  $item = Get-Item -LiteralPath $LiteralPath -Force -ErrorAction Stop
  if ($item.PSIsContainer -or $item.Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) {
    throw 'The installed file is not a regular file.'
  }
  $identity = Get-InstallFileIdentity -LiteralPath $LiteralPath
  if (-not $identity) {
    throw 'Could not determine the installed file object identity.'
  }
  return [pscustomobject]@{
    Identity = $identity
    Length = $item.Length
    Sha256 = (Get-FileHash -LiteralPath $LiteralPath -Algorithm SHA256).Hash.ToLowerInvariant()
  }
}

function Test-InstallFileState {
  param([string]$LiteralPath, $Expected)
  if ($null -eq $Expected -or -not $Expected.Identity) { return $false }
  try {
    $current = Get-InstallFileState -LiteralPath $LiteralPath
  }
  catch {
    return $false
  }
  return (
    $current.Identity -eq $Expected.Identity -and
    $current.Length -eq $Expected.Length -and
    $current.Sha256 -eq $Expected.Sha256
  )
}

function Install-CompanionFile {
  param(
    [string]$Candidate,
    [string]$Destination,
    [string]$Journal,
    [int]$Index
  )
  $next = Join-Path $Journal 'next.exe'
  $backup = Join-Path $Journal ("previous-" + $Index)
  Copy-Item -LiteralPath $Candidate -Destination $next
  # Record the staged file's object identity before commit. ReplaceFile
  # preserves the replacement file's file ID at the destination, so
  # rollback never depends on a post-commit read of a mutable path.
  $state = Get-InstallFileState -LiteralPath $next
  if (Test-Path -LiteralPath $Destination) {
    [IO.File]::Replace($next, $Destination, $backup)
  } else {
    [IO.File]::Move($next, $Destination)
  }
  return @{ Path = $Destination; Backup = $backup; State = $state }
}

function Restore-InstallChanges {
  param([object[]]$Changes)
  $residual = @()
  $conflict = $false
  foreach ($change in $Changes) {
    try {
      if (-not (Test-InstallFileState -LiteralPath $change.Path -Expected $change.State)) {
        $conflict = $true
        [Console]::Error.WriteLine("CoSpace install conflict: $($change.Path) was changed outside this installation; it was left unchanged.")
        continue
      }
      if (Test-Path -LiteralPath $change.Backup -PathType Leaf) {
        if ([IO.File]::Exists($change.Path)) {
          if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) {
            # ReplaceFile records the replaced file in a real backup path; an
            # empty path is rejected. Keep that discarded file inside the
            # journal's volume so a failed restore still has recovery material.
            $discarded = Join-Path (Split-Path -Parent $change.Backup) (
              '.restore-' + [Guid]::NewGuid().ToString('N')
            )
            [IO.File]::Replace($change.Backup, $change.Path, $discarded)
            Remove-Item -LiteralPath $discarded -Force -ErrorAction SilentlyContinue
          }
          else {
            [IO.File]::Move($change.Backup, $change.Path, $true)
          }
        }
        else {
          [IO.File]::Move($change.Backup, $change.Path)
        }
      }
      else {
        [IO.File]::Delete($change.Path)
      }
    }
    catch {
      $message = $_.Exception.Message
      $residual += "$($change.Path): $message"
      [Console]::Error.WriteLine("CoSpace install rollback error for $($change.Path): $message")
    }
  }
  return [pscustomobject]@{ Residual = @($residual); Conflict = $conflict }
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
$lockStream = $null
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
  # Only accept digests authenticated by the trusted site build.
  $pins = '__COSPACE_INSTALL_PINS__' -split '\r?\n'
  $prefix = "$versionValue|$archive|$actual|"
  $match = @($pins | Where-Object { $_.StartsWith($prefix, [StringComparison]::Ordinal) })
  if ($match.Count -ne 1) { throw 'Archive does not match the trusted installer manifest.' }
  $pinnedSkill = $match[0].Substring($prefix.Length).Trim()
  Assert-CompanionArchive -ArchivePath $zip -BinaryName 'cospace-companion.exe'
  $stage = Join-Path $temp 'stage'
  Expand-Archive -LiteralPath $zip -DestinationPath $stage
  $staged = @(Get-ChildItem -LiteralPath $stage -Force)
  if (
    $staged.Count -ne 1 -or
    $staged[0].PSIsContainer -or
    $staged[0].Name -cne 'cospace-companion.exe' -or
    $staged[0].Length -le 0 -or
    $staged[0].Attributes.HasFlag([IO.FileAttributes]::ReparsePoint)
  ) {
    throw 'The archive did not contain only a non-empty regular cospace-companion.exe file.'
  }
  $candidate = $staged[0].FullName
  $lockStream = Open-InstallLock -InstallRoot $installRoot
  New-Item -ItemType Directory -Path $versionRoot -Force | Out-Null
  $targetBin = Join-Path $versionRoot 'cospace-companion.exe'
  New-Item -ItemType Directory -Path (Split-Path $binPath) -Force | Out-Null
  $journal = Join-Path $installRoot ('.install-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $journal | Out-Null
  $changes = @()
  $keepJournal = $false
  try {
    foreach ($destination in @($targetBin, $binPath)) {
      $change = Install-CompanionFile -Candidate $candidate -Destination $destination -Journal $journal -Index $changes.Count
      $changes = @($change) + $changes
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
    $rollback = Restore-InstallChanges -Changes $changes
    if (@($rollback.Residual).Count) {
      $keepJournal = $true
      throw "Rollback incomplete: $($rollback.Residual -join ', '); backups: $journal; browser registration was not completed; Skill not run"
    }
    if ($rollback.Conflict) {
      $keepJournal = $true
      throw "$failure Rollback kept external changes; recovery backups: $journal; browser registration was not completed; Skill not run"
    }
    throw "$failure Binary and entry rolled back; browser registration was not completed; Skill not run"
  } finally {
    if (-not $keepJournal) { Remove-Item -LiteralPath $journal -Recurse -Force -ErrorAction SilentlyContinue }
  }
} finally {
  if ($lockStream) {
    $lockStream.Dispose()
    $lockStream = $null
  }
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

# Return the recorded digest only when the marker exists and has the expected shape.
# Set SkillMarkerReadFailed only when an existing marker could not be read; a
# missing file or malformed JSON remains a protective skip or marker repair case.
function Read-SkillMarkerDigest {
  param([string]$MarkerPath)
  $script:SkillMarkerReadFailed = $false
  if (-not (Test-Path -LiteralPath $MarkerPath -PathType Leaf)) { return $null }
  try {
    $raw = Get-Content -LiteralPath $MarkerPath -Raw -ErrorAction Stop
  }
  catch {
    $script:SkillMarkerReadFailed = $true
    return $null
  }
  try {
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

$script:SkillInstalled = 0
$script:SkillCurrent = 0
$script:SkillSkipped = 0
$script:SkillFailed = 0
$script:SkillAgentsFound = 0
$script:SkillSourceFailed = $false
$script:SkillMarkerReadFailed = $false

function Install-Skill {
  $skillUrl = "$downloadBase/$versionValue/skills/cospace-review/SKILL.md"
  $skillTemp = Join-Path ([IO.Path]::GetTempPath()) ('cospace-skill-' + [Guid]::NewGuid().ToString('N'))
  try {
    try {
      Get-File $skillUrl $skillTemp
      Get-File "$skillUrl.sha256" "$skillTemp.sha256"
    }
    catch {
      Write-Warning 'Could not download the CoSpace skill; the skill was not installed.'
      $script:SkillSourceFailed = $true
      $script:SkillFailed += 1
      return
    }
    try {
      $expected = ((Get-Content -LiteralPath "$skillTemp.sha256" -TotalCount 1) -split '\s+')[0].ToLowerInvariant()
      $actual = (Get-FileHash -LiteralPath $skillTemp -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    catch {
      Write-Warning 'Could not calculate the CoSpace skill checksum; the skill was not installed.'
      $script:SkillSourceFailed = $true
      $script:SkillFailed += 1
      return
    }
    if (-not $expected -or $expected -notmatch '^[a-f0-9]{64}$') {
      Write-Warning 'The CoSpace skill checksum file is empty or invalid; the skill was not installed.'
      $script:SkillSourceFailed = $true
      $script:SkillFailed += 1
      return
    }
    if ($expected -ne $actual -or $pinnedSkill -cne $actual) {
      Write-Warning 'The CoSpace skill checksum does not match the downloaded file; the skill was not installed.'
      $script:SkillSourceFailed = $true
      $script:SkillFailed += 1
      return
    }
    foreach ($agentDir in @('.claude', '.cursor', '.agents', '.workbuddy', '.gemini', '.copilot', '.codeium', '.config\opencode')) {
      $base = Join-Path $env:USERPROFILE $agentDir
      if (-not (Test-Path -LiteralPath $base -PathType Container)) { continue }
      $script:SkillAgentsFound += 1
      if (-not (Test-SafeSkillPath -LiteralPath $base -Kind Directory)) {
        Write-Warning "Skipped the CoSpace skill for ${agentDir}: the path contains a symbolic link or is not a directory."
        $script:SkillSkipped += 1
        continue
      }
      $destination = Join-Path $base 'skills\cospace-review'
      $existing = Join-Path $destination 'SKILL.md'
      $marker = Join-Path $destination '.cospace-install.json'
      if (-not (Test-SafeSkillPath -LiteralPath $destination -Kind Directory)) {
        Write-Warning "Skipped the CoSpace skill for ${agentDir}: the path contains a symbolic link or is not a directory."
        $script:SkillSkipped += 1
        continue
      }
      if (-not (Test-SafeSkillPath -LiteralPath $existing -Kind File)) {
        Write-Warning "Skipped the CoSpace skill for ${agentDir}: the skill file is a symbolic link or not a regular file."
        $script:SkillSkipped += 1
        continue
      }
      if (-not (Test-SafeSkillPath -LiteralPath $marker -Kind File)) {
        Write-Warning "Skipped the CoSpace skill for ${agentDir}: the install marker is a symbolic link or not a regular file."
        $script:SkillSkipped += 1
        continue
      }
      if (-not (Test-Path -LiteralPath $destination -PathType Container)) {
        try {
          New-Item -ItemType Directory -Path $destination -Force -ErrorAction Stop | Out-Null
        }
        catch {
          Write-Warning "Could not create the CoSpace skill directory for ${agentDir}."
          $script:SkillFailed += 1
          continue
        }
      }
      if (-not (Test-Path -LiteralPath $existing -PathType Leaf)) {
        if (Test-Path -LiteralPath $marker -PathType Leaf) {
          Write-Warning "Kept the existing CoSpace skill for ${agentDir}: its install marker is present but SKILL.md is missing; the existing skill was left unchanged."
          $script:SkillSkipped += 1
          continue
        }
        if (-not (Write-SkillFile -Source $skillTemp -Destination $existing -Digest $actual)) {
          Write-Warning "Could not install the CoSpace skill for ${agentDir}: the file could not be written."
          $script:SkillFailed += 1
          continue
        }
        try {
          Write-SkillMarker -Directory $destination -Digest $actual
          Write-Output "  Installed the CoSpace skill for $agentDir"
          $script:SkillInstalled += 1
        }
        catch {
          Write-Warning "Could not record the CoSpace skill install marker in $destination; removed the unowned copy for retry."
          Remove-Item -LiteralPath $existing -Force -ErrorAction SilentlyContinue
          Remove-Item -LiteralPath $marker -Force -ErrorAction SilentlyContinue
          $script:SkillFailed += 1
        }
        continue
      }
      try {
        $existingHash = (Get-FileHash -LiteralPath $existing -Algorithm SHA256).Hash.ToLowerInvariant()
      }
      catch {
        Write-Warning "Could not read the existing CoSpace skill for ${agentDir}; the existing skill was left unchanged."
        $script:SkillFailed += 1
        continue
      }
      if ($existingHash -eq $actual) {
        $recorded = Read-SkillMarkerDigest -MarkerPath $marker
        if ($script:SkillMarkerReadFailed) {
          Write-Warning "Could not read the existing CoSpace skill install marker for ${agentDir}; the existing skill and marker were left unchanged."
          $script:SkillFailed += 1
          continue
        }
        if ($recorded -ne $actual) {
          try {
            Write-SkillMarker -Directory $destination -Digest $actual
            Write-Output "  CoSpace skill is current for $agentDir"
            $script:SkillCurrent += 1
          }
          catch {
            Write-Warning "CoSpace skill content is current for ${agentDir}, but the install marker could not be recorded."
            $script:SkillFailed += 1
          }
        }
        else {
          Write-Output "  CoSpace skill is current for $agentDir"
          $script:SkillCurrent += 1
        }
        continue
      }
      $recorded = Read-SkillMarkerDigest -MarkerPath $marker
      if ($script:SkillMarkerReadFailed) {
        Write-Warning "Could not read the existing CoSpace skill install marker for ${agentDir}; the existing skill and marker were left unchanged."
        $script:SkillFailed += 1
        continue
      }
      if (-not $recorded -or $recorded -ne $existingHash) {
        Write-Warning "Kept the existing CoSpace skill for ${agentDir}: it was edited or its install marker is missing or invalid; the existing skill was left unchanged."
        $script:SkillSkipped += 1
        continue
      }
      try {
        $markerBytes = [IO.File]::ReadAllBytes($marker)
      }
      catch {
        Write-Warning "Could not save the existing CoSpace skill marker for ${agentDir}; the existing skill was left unchanged."
        $script:SkillFailed += 1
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
        $script:SkillFailed += 1
        continue
      }
      Write-Output "  Kept the previous skill at $backup"
      if (-not (Write-SkillFile -Source $skillTemp -Destination $existing -Digest $actual)) {
        Write-Warning "Kept the existing CoSpace skill for ${agentDir}: the replacement could not be written; the existing skill was left unchanged."
        $script:SkillFailed += 1
        continue
      }
      try {
        Write-SkillMarker -Directory $destination -Digest $actual
        Write-Output "  Installed the CoSpace skill for $agentDir"
        $script:SkillInstalled += 1
      }
      catch {
        Write-Warning "Could not record the CoSpace skill install marker in $destination; restoring the previous skill."
        $restoreFailed = $false
        try {
          [IO.File]::WriteAllBytes($marker, $markerBytes)
        }
        catch {
          Write-Warning "Could not restore the previous CoSpace skill marker for ${agentDir}."
          $restoreFailed = $true
        }
        if (-not (Write-SkillFile -Source $backup -Destination $existing -Digest $existingHash)) {
          Write-Warning "Could not restore the previous CoSpace skill for ${agentDir}; the backup remains at $backup."
          $restoreFailed = $true
        }
        if (-not $restoreFailed) {
          Write-Warning "Restored the previous CoSpace skill for ${agentDir}; rerun after fixing the marker write."
        }
        $script:SkillFailed += 1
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
$skillStatus = 0
try { Install-Skill } catch { Write-Warning 'The CoSpace skill installation stopped with an unexpected error.'; $script:SkillFailed += 1; $skillStatus = 1 }
Write-Output "CoSpace skill summary: installed=$($script:SkillInstalled), current=$($script:SkillCurrent), skipped=$($script:SkillSkipped), failed=$($script:SkillFailed)"
if (-not $script:SkillSourceFailed -and $script:SkillAgentsFound -eq 0) {
  Write-Warning 'No supported assistant directory was found; the CoSpace skill was not installed.'
}
if ($script:SkillSourceFailed -or $script:SkillFailed -gt 0 -or $skillStatus -ne 0) {
  [Console]::Error.WriteLine('Companion binary and browser registration completed, but the CoSpace skill installation was incomplete.')
  [Console]::Error.WriteLine('Fix the reported Skill problems and rerun this installer to retry the Skill; the binary and browser registration are already complete.')
  exit 1
}
Write-Output 'Companion binary and browser registration completed.'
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
