param(
  [string]$Agent,
  [string]$ExtensionId,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$nodeVersion = '22.22.2'
$packageName = 'agent-co-space'
$supportedAgents = @('workbuddy', 'claude-code', 'codex', 'cursor', 'gemini-cli', 'github-copilot', 'cline', 'windsurf', 'opencode')

if (-not $Uninstall) {
  if (-not $Agent) { $Agent = Read-Host 'Agent name (workbuddy, claude-code, codex, cursor, gemini-cli, github-copilot, cline, windsurf, opencode)' }
  if ($supportedAgents -cnotcontains $Agent) { throw 'Choose one of the supported Agent names.' }
  if (-not $ExtensionId) { $ExtensionId = Read-Host 'CoSpace Chrome extension ID (32 letters a-p)' }
  if ($ExtensionId -cnotmatch '^[a-p]{32}$') { throw 'The Chrome extension ID must contain 32 letters a-p.' }
}
elseif ($Agent -or $ExtensionId) {
  throw 'Do not pass -Agent or -ExtensionId with -Uninstall.'
}
$processorArchitecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
if (-not [Environment]::Is64BitOperatingSystem -or $processorArchitecture -notin @('AMD64', 'ARM64')) {
  throw 'This installer currently supports 64-bit Windows on x64 or ARM64.'
}
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$nodeArch = if ($processorArchitecture -eq 'ARM64') { 'arm64' } else { 'x64' }
$archive = "node-v$nodeVersion-win-$nodeArch.zip"
$base = Join-Path $env:LOCALAPPDATA 'CoSpace'
$runtimeDir = Join-Path $base "runtimes/node-v$nodeVersion-win-$nodeArch"
$node = Join-Path $runtimeDir 'node.exe'
$npmCli = Join-Path $runtimeDir 'node_modules/npm/bin/npm-cli.js'
New-Item -ItemType Directory -Path (Join-Path $base 'runtimes') -Force | Out-Null

if ($Uninstall -and -not (Test-Path -LiteralPath $node -PathType Leaf)) {
  throw 'The CoSpace runtime is missing; there is no complete one-command installation to remove.'
}
if (-not (Test-Path -LiteralPath $node -PathType Leaf) -and (Test-Path -LiteralPath $runtimeDir)) {
  throw 'An incomplete Node.js runtime directory exists; remove it before retrying.'
}
if (-not (Test-Path -LiteralPath $node -PathType Leaf)) {
  $temp = Join-Path ([IO.Path]::GetTempPath()) ("cospace-node-" + [Guid]::NewGuid().ToString('N'))
  $zip = Join-Path $temp $archive
  $checksums = Join-Path $temp 'SHASUMS256.txt'
  New-Item -ItemType Directory -Path $temp | Out-Null
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v$nodeVersion/$archive" -OutFile $zip
    Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v$nodeVersion/SHASUMS256.txt" -OutFile $checksums
    $checksumLine = Get-Content -LiteralPath $checksums | Where-Object { $_ -match "\s+$([regex]::Escape($archive))$" } | Select-Object -First 1
    if (-not $checksumLine) { throw 'Node.js checksum was not found.' }
    $expectedHash = ($checksumLine -split '\s+')[0].ToLowerInvariant()
    $actualHash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($expectedHash -ne $actualHash) { throw 'Node.js archive checksum verification failed.' }
    Expand-Archive -LiteralPath $zip -DestinationPath (Join-Path $temp 'expanded')
    $source = Join-Path (Join-Path $temp 'expanded') "node-v$nodeVersion-win-$nodeArch"
    Move-Item -LiteralPath $source -Destination $runtimeDir
  }
  finally {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

if ($Uninstall) {
  $currentVersionPath = Join-Path $base 'current-version'
  if (-not (Test-Path -LiteralPath $currentVersionPath -PathType Leaf)) { throw 'No CoSpace one-command installation was found.' }
  $installedVersion = (Get-Content -LiteralPath $currentVersionPath -Raw).Trim()
  if ($installedVersion -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$') { throw 'The CoSpace installation version marker is invalid.' }
  $installedCli = Join-Path $base "versions/$installedVersion/node_modules/$packageName/dist/cospace-agent-space.mjs"
  if (-not (Test-Path -LiteralPath $installedCli -PathType Leaf)) { throw 'The installed Companion package is missing.' }
  & $node $installedCli uninstall
  if ($LASTEXITCODE -ne 0) { throw 'CoSpace uninstall did not complete.' }
  exit 0
}

$versionOutput = & $node $npmCli view "$packageName@latest" version --json
$version = ($versionOutput | Out-String).Trim().Trim('"')
if ($version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$') { throw 'Could not resolve the latest Companion version from npm.' }
$installRoot = Join-Path $base "versions/$version"
$packageDir = Join-Path $installRoot "node_modules/$packageName"
if (-not (Test-Path -LiteralPath (Join-Path $packageDir 'package.json') -PathType Leaf)) {
  if (Test-Path -LiteralPath $installRoot) { throw 'An incomplete CoSpace installation exists for this version; remove it before retrying.' }
  $tempInstall = Join-Path $base ('.install-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tempInstall | Out-Null
  try {
    & $node $npmCli install --prefix $tempInstall --no-save --omit=dev --ignore-scripts --no-audit --no-fund "$packageName@$version"
    if ($LASTEXITCODE -ne 0) { throw 'Could not download the CoSpace Companion package.' }
    New-Item -ItemType Directory -Path (Join-Path $base 'versions') -Force | Out-Null
    Move-Item -LiteralPath $tempInstall -Destination $installRoot
  }
  finally {
    if (Test-Path -LiteralPath $tempInstall) { Remove-Item -LiteralPath $tempInstall -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

if (-not (Test-Path -LiteralPath $installRoot)) { throw 'The installed Companion package is missing.' }
$versionTemp = Join-Path $base 'current-version.tmp'
Set-Content -LiteralPath $versionTemp -Value $version -NoNewline
Move-Item -LiteralPath $versionTemp -Destination (Join-Path $base 'current-version') -Force
& $node (Join-Path $packageDir 'dist/cospace-agent-space.mjs') setup --agent $Agent --extension-id $ExtensionId
if ($LASTEXITCODE -ne 0) { throw 'CoSpace setup did not complete.' }
Write-Output "CoSpace Companion $version is ready. Restart $Agent to connect it."
