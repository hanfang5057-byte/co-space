import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cospaceReviewSkill } from '../packages/agent-contract/src/index.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const installer = path.join(root, 'install/install.sh');
const psInstaller = path.join(root, 'install/install.ps1');
const desired = cospaceReviewSkill();
const EXTENSION_ID = 'a'.repeat(32);
const digest = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

/** The shim resolves `file://` URLs locally, so tests never use the network. */
const FAKE_CURL = `#!/bin/sh
out=
url=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    --connect-timeout|--max-time|--retry|--retry-delay) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
[ -n "$out" ] && [ -n "$url" ] || exit 2
src=\${url#file://}
[ -f "$src" ] || exit 22
cp "$src" "$out"
`;

type BinaryMode = 'ok' | 'pause-fail' | 'pause-once-fail';

function fakeBinaryScript(version: string, mode: BinaryMode): string {
  const register = `if [ -n "$COSPACE_TEST_REGISTRATION" ]; then
  printf '%s\\n' '${version}' > "$COSPACE_TEST_REGISTRATION"
fi
exit 0`;
  if (mode === 'ok') return `#!/bin/sh\n${register}\n`;
  const pause = `if [ -n "$COSPACE_TEST_SYNC" ]; then
  printf '%s\\n' '${version}' > "$COSPACE_TEST_SYNC/ready-${version}"
  wait_count=0
  while [ ! -f "$COSPACE_TEST_SYNC/release-${version}" ]; do
    wait_count=$((wait_count + 1))
    if [ "$wait_count" -ge 600 ]; then exit 1; fi
    sleep 0.05
  done
fi
exit 1`;
  if (mode === 'pause-fail') return `#!/bin/sh\n${pause}\n`;
  return `#!/bin/sh
if [ -n "$COSPACE_TEST_SYNC" ] && [ -f "$COSPACE_TEST_SYNC/pause-${version}" ]; then
  ${pause}
fi
${register}
`;
}

interface Sandbox {
  root: string;
  home: string;
  tmp: string;
  site: string;
  sync: string;
  registration: string;
  installRoot: string;
  entry: string;
  skillDir: string;
}

/** Build a local download site with the requested Companion versions. */
async function createSandbox(versions: Record<string, BinaryMode>): Promise<Sandbox> {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'cospace-concurrency-'));
  const home = path.join(rootDir, 'home');
  const tmp = path.join(rootDir, 'tmp');
  const bin = path.join(rootDir, 'bin');
  const shim = path.join(rootDir, 'shim');
  const site = path.join(rootDir, 'site');
  const sync = path.join(rootDir, 'sync');
  for (const directory of [home, tmp, bin, shim, sync]) {
    await mkdir(directory, { recursive: true });
  }
  await mkdir(path.join(home, '.workbuddy'), { recursive: true });

  const platform = `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${
    process.arch === 'arm64' ? 'arm64' : 'x64'
  }`;
  const archiveName = `cospace-companion-${platform}.tar.gz`;
  for (const [version, mode] of Object.entries(versions)) {
    const versionDir = path.join(site, 'downloads/browser-companion', version);
    const buildDir = path.join(rootDir, `build-${version}`);
    await mkdir(versionDir, { recursive: true });
    await mkdir(buildDir, { recursive: true });
    const binary = path.join(buildDir, 'cospace-companion');
    await writeFile(binary, fakeBinaryScript(version, mode));
    await chmod(binary, 0o755);
    const archive = path.join(versionDir, archiveName);
    const tar = spawnSync('tar', ['-czf', archive, '-C', buildDir, 'cospace-companion'], {
      encoding: 'utf8',
    });
    assert.equal(tar.status, 0, tar.stderr);
    await writeFile(`${archive}.sha256`, `${digest(await readFile(archive))}  ${archiveName}\n`);

    const skill = path.join(versionDir, 'skills/cospace-review/SKILL.md');
    await mkdir(path.dirname(skill), { recursive: true });
    await writeFile(skill, desired);
    await writeFile(`${skill}.sha256`, `${digest(desired)}  SKILL.md\n`);
  }

  const curl = path.join(shim, 'curl');
  await writeFile(curl, FAKE_CURL);
  await chmod(curl, 0o755);

  const installRoot =
    process.platform === 'darwin'
      ? path.join(home, '.cospace-companion')
      : path.join(home, '.local/share/cospace-companion');
  return {
    root: rootDir,
    home,
    tmp,
    site,
    sync,
    registration: path.join(rootDir, 'registration.txt'),
    installRoot,
    entry: path.join(installRoot, 'bin/cospace-companion'),
    skillDir: path.join(home, '.workbuddy/skills/cospace-review'),
  };
}

function installerEnv(sandbox: Sandbox): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: sandbox.home,
    XDG_CONFIG_HOME: path.join(sandbox.home, '.config'),
    XDG_DATA_HOME: path.join(sandbox.home, '.local/share'),
    COSPACE_SITE_BASE: `file://${sandbox.site}`,
    PATH: `${path.join(sandbox.root, 'shim')}:${process.env.PATH ?? ''}`,
    TMPDIR: sandbox.tmp,
    COSPACE_TEST_SYNC: sandbox.sync,
    COSPACE_TEST_REGISTRATION: sandbox.registration,
  };
}

interface InstallResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runInstall(sandbox: Sandbox, version: string): InstallResult {
  const result = spawnSync(
    'sh',
    [installer, '--version', version, '--extension-id', EXTENSION_ID],
    { encoding: 'utf8', env: installerEnv(sandbox), timeout: 30_000 },
  );
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

interface PausedInstall {
  child: ChildProcess;
  result: Promise<InstallResult>;
}

function startPausedInstall(sandbox: Sandbox, version: string): PausedInstall {
  const child = spawn('sh', [installer, '--version', version, '--extension-id', EXTENSION_ID], {
    env: installerEnv(sandbox),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const result = new Promise<InstallResult>((resolve) => {
    child.on('close', (code) => resolve({ status: code ?? -1, stdout, stderr }));
    child.on('error', () => resolve({ status: -1, stdout, stderr }));
  });
  return { child, result };
}

async function waitForFile(file: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await lstat(file);
      return;
    } catch {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

async function releasePausedInstall(
  sandbox: Sandbox,
  version: string,
  paused: PausedInstall,
): Promise<InstallResult> {
  await writeFile(path.join(sandbox.sync, `release-${version}`), 'go\n').catch(() => {});
  const timeout = setTimeout(() => paused.child.kill('SIGKILL'), 10_000);
  try {
    return await paused.result;
  } finally {
    clearTimeout(timeout);
  }
}

async function stopPausedInstall(
  sandbox: Sandbox,
  version: string,
  paused: PausedInstall | undefined,
): Promise<void> {
  if (!paused) return;
  await writeFile(path.join(sandbox.sync, `release-${version}`), 'go\n').catch(() => {});
  const timeout = setTimeout(() => paused.child.kill('SIGKILL'), 5000);
  try {
    await paused.result;
  } finally {
    clearTimeout(timeout);
  }
}

let externalCounter = 0;

/** Simulate a write that bypasses the installer lock (manual change or updater). */
async function externalInstall(
  sandbox: Sandbox,
  version: string,
  bytes: string,
  registration?: string,
): Promise<void> {
  externalCounter += 1;
  const target = path.join(sandbox.installRoot, 'versions', version, 'cospace-companion');
  await mkdir(path.dirname(target), { recursive: true });
  await mkdir(path.join(sandbox.installRoot, 'bin'), { recursive: true });
  const targetTemp = path.join(
    path.dirname(target),
    `.external-target-${process.pid}-${externalCounter}`,
  );
  await writeFile(targetTemp, bytes);
  await chmod(targetTemp, 0o755);
  await rename(targetTemp, target);
  const entryTemp = path.join(
    sandbox.installRoot,
    'bin',
    `.external-entry-${process.pid}-${externalCounter}`,
  );
  await symlink(target, entryTemp);
  await rename(entryTemp, sandbox.entry);
  if (registration !== undefined) {
    await writeFile(sandbox.registration, `${registration}\n`);
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function entryTarget(sandbox: Sandbox): Promise<string | null> {
  try {
    return await readlink(sandbox.entry);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Transaction journals kept under the installation root. */
async function journals(sandbox: Sandbox): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(sandbox.installRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const kept: string[] = [];
  for (const name of names) {
    if (!name.startsWith('.install.')) continue;
    if (name === '.install.lock' || name.startsWith('.install.lock.')) continue;
    const full = path.join(sandbox.installRoot, name);
    if ((await lstat(full)).isDirectory()) kept.push(full);
  }
  return kept;
}

async function skillInstalled(sandbox: Sandbox): Promise<boolean> {
  return exists(path.join(sandbox.skillDir, 'SKILL.md'));
}

function deadProcessId(): string {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const output = spawnSync('sh', ['-c', 'echo $$'], { encoding: 'utf8' }).stdout.trim();
    if (!/^[0-9]+$/u.test(output)) continue;
    try {
      process.kill(Number(output), 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') return output;
    }
  }
  return '2147483646';
}

const shAvailable = spawnSync('sh', ['-c', 'exit 0'], { stdio: 'ignore' }).status === 0;
const tarAvailable = spawnSync('tar', ['--version'], { stdio: 'ignore' }).error === undefined;
const skip =
  process.platform === 'win32'
    ? 'install.sh targets macOS and Linux'
    : !shAvailable || !tarAvailable
      ? 'the installer needs sh and tar'
      : false;

const powershellExecutable = (() => {
  for (const candidate of process.platform === 'win32' ? ['pwsh', 'powershell'] : ['pwsh']) {
    const result = spawnSync(candidate, ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], {
      stdio: 'ignore',
    });
    if (result.status === 0) return candidate;
  }
  return null;
})();
const powershellSkip = !powershellExecutable ? 'PowerShell is not installed' : false;

test(
  'concurrent installer is rejected while the lock is held and retries after rollback',
  { skip },
  async () => {
    const sandbox = await createSandbox({ '1.0.0': 'pause-fail', '1.0.1': 'ok' });
    const target100 = path.join(sandbox.installRoot, 'versions/1.0.0/cospace-companion');
    const target101 = path.join(sandbox.installRoot, 'versions/1.0.1/cospace-companion');
    let paused: PausedInstall | undefined;
    try {
      paused = startPausedInstall(sandbox, '1.0.0');
      await waitForFile(path.join(sandbox.sync, 'ready-1.0.0'));
      assert.equal(await entryTarget(sandbox), target100);

      const concurrent = runInstall(sandbox, '1.0.1');
      assert.notEqual(concurrent.status, 0);
      assert.match(concurrent.stderr, /another CoSpace installation is already running/i);
      assert.equal(await entryTarget(sandbox), target100);
      assert.equal(await exists(target101), false);
      assert.equal(await exists(sandbox.registration), false);
      assert.equal(await skillInstalled(sandbox), false);

      const failed = await releasePausedInstall(sandbox, '1.0.0', paused);
      paused = undefined;
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, /Binary and entry rolled back/);
      assert.match(failed.stderr, /Skill not run/);
      assert.doesNotMatch(failed.stderr, /changed outside this installation/);
      assert.equal(await entryTarget(sandbox), null);
      assert.equal(await exists(target100), false);
      assert.equal(await exists(target101), false);
      assert.equal(await exists(sandbox.registration), false);
      assert.equal(await skillInstalled(sandbox), false);
      assert.deepEqual(await journals(sandbox), []);
      assert.equal(await exists(path.join(sandbox.installRoot, '.install.lock')), false);

      const retry = runInstall(sandbox, '1.0.1');
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(await entryTarget(sandbox), target101);
      assert.match(await readFile(target101, 'utf8'), /'1\.0\.1'/);
      assert.equal(await readFile(sandbox.registration, 'utf8'), '1.0.1\n');
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
    } finally {
      await stopPausedInstall(sandbox, '1.0.0', paused);
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test(
  'rollback keeps an external same-version replacement and preserves recovery backups',
  { skip },
  async () => {
    const sandbox = await createSandbox({ '1.0.0': 'pause-fail' });
    const target100 = path.join(sandbox.installRoot, 'versions/1.0.0/cospace-companion');
    const installedBytes = fakeBinaryScript('1.0.0', 'pause-fail');
    let paused: PausedInstall | undefined;
    try {
      await externalInstall(sandbox, '1.0.0', 'old-1.0.0-bytes\n', 'old-registration');
      paused = startPausedInstall(sandbox, '1.0.0');
      await waitForFile(path.join(sandbox.sync, 'ready-1.0.0'));
      assert.equal(await readFile(target100, 'utf8'), installedBytes);

      await externalInstall(sandbox, '1.0.0', installedBytes, 'external-registration');
      const failed = await releasePausedInstall(sandbox, '1.0.0', paused);
      paused = undefined;
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, /changed outside this installation/);
      assert.equal((failed.stderr.match(/changed outside this installation/g) ?? []).length, 2);
      assert.match(failed.stderr, /recovery backups:/);
      assert.match(failed.stderr, /Skill not run/);

      assert.equal(await readFile(target100, 'utf8'), installedBytes);
      assert.equal(await entryTarget(sandbox), target100);
      assert.equal(await readFile(sandbox.registration, 'utf8'), 'external-registration\n');
      assert.equal(await skillInstalled(sandbox), false);

      const kept = await journals(sandbox);
      assert.equal(kept.length, 1);
      assert.equal(await readFile(path.join(kept[0]!, 'target'), 'utf8'), 'old-1.0.0-bytes\n');
      assert.equal(await readlink(path.join(kept[0]!, 'entry')), target100);
    } finally {
      await stopPausedInstall(sandbox, '1.0.0', paused);
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test(
  'rollback keeps a newer external install and preserves the previous entry backup',
  { skip },
  async () => {
    const sandbox = await createSandbox({ '1.0.0': 'pause-fail', '1.0.1': 'ok' });
    const target090 = path.join(sandbox.installRoot, 'versions/0.9.0/cospace-companion');
    const target100 = path.join(sandbox.installRoot, 'versions/1.0.0/cospace-companion');
    const target101 = path.join(sandbox.installRoot, 'versions/1.0.1/cospace-companion');
    let paused: PausedInstall | undefined;
    try {
      await externalInstall(sandbox, '0.9.0', 'old-0.9.0-bytes\n', '0.9.0');
      paused = startPausedInstall(sandbox, '1.0.0');
      await waitForFile(path.join(sandbox.sync, 'ready-1.0.0'));
      assert.equal(await entryTarget(sandbox), target100);

      await externalInstall(sandbox, '1.0.1', 'external-1.0.1-bytes\n', '1.0.1');
      const failed = await releasePausedInstall(sandbox, '1.0.0', paused);
      paused = undefined;
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, /changed outside this installation/);
      assert.match(failed.stderr, /recovery backups:/);
      assert.match(failed.stderr, /Skill not run/);

      assert.equal(await exists(target100), false);
      assert.equal(await readFile(target090, 'utf8'), 'old-0.9.0-bytes\n');
      assert.equal(await readFile(target101, 'utf8'), 'external-1.0.1-bytes\n');
      assert.equal(await entryTarget(sandbox), target101);
      assert.equal(await readFile(sandbox.registration, 'utf8'), '1.0.1\n');
      assert.equal(await skillInstalled(sandbox), false);

      const kept = await journals(sandbox);
      assert.equal(kept.length, 1);
      assert.equal(await readlink(path.join(kept[0]!, 'entry')), target090);
      assert.equal(await exists(path.join(kept[0]!, 'target')), false);
    } finally {
      await stopPausedInstall(sandbox, '1.0.0', paused);
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test(
  'failed install restores the previous entry and retries after the lock is released',
  { skip },
  async () => {
    const sandbox = await createSandbox({ '1.0.0': 'pause-once-fail' });
    const target090 = path.join(sandbox.installRoot, 'versions/0.9.0/cospace-companion');
    const target100 = path.join(sandbox.installRoot, 'versions/1.0.0/cospace-companion');
    const pauseFlag = path.join(sandbox.sync, 'pause-1.0.0');
    let paused: PausedInstall | undefined;
    try {
      await externalInstall(sandbox, '0.9.0', 'old-0.9.0-bytes\n', '0.9.0');
      await writeFile(pauseFlag, 'pause\n');
      paused = startPausedInstall(sandbox, '1.0.0');
      await waitForFile(path.join(sandbox.sync, 'ready-1.0.0'));

      const failed = await releasePausedInstall(sandbox, '1.0.0', paused);
      paused = undefined;
      assert.notEqual(failed.status, 0);
      assert.match(failed.stderr, /Binary and entry rolled back/);
      assert.doesNotMatch(failed.stderr, /changed outside this installation/);
      assert.match(failed.stderr, /Skill not run/);
      assert.equal(await entryTarget(sandbox), target090);
      assert.equal(await readFile(target090, 'utf8'), 'old-0.9.0-bytes\n');
      assert.equal(await exists(target100), false);
      assert.equal(await readFile(sandbox.registration, 'utf8'), '0.9.0\n');
      assert.equal(await skillInstalled(sandbox), false);
      assert.deepEqual(await journals(sandbox), []);

      await rm(pauseFlag);
      const retry = runInstall(sandbox, '1.0.0');
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(await entryTarget(sandbox), target100);
      assert.equal(await readFile(sandbox.registration, 'utf8'), '1.0.0\n');
      assert.equal(await readFile(path.join(sandbox.skillDir, 'SKILL.md'), 'utf8'), desired);
    } finally {
      await stopPausedInstall(sandbox, '1.0.0', paused);
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test('a lock left by a dead or malformed installer does not block a retry', { skip }, async () => {
  for (const lockContent of [`${deadProcessId()}:0\n`, 'not-a-pid\n']) {
    const sandbox = await createSandbox({ '1.0.1': 'ok' });
    try {
      await mkdir(sandbox.installRoot, { recursive: true });
      await writeFile(path.join(sandbox.installRoot, '.install.lock'), lockContent);
      const result = runInstall(sandbox, '1.0.1');
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        await entryTarget(sandbox),
        path.join(sandbox.installRoot, 'versions/1.0.1/cospace-companion'),
      );
      assert.equal(await exists(path.join(sandbox.installRoot, '.install.lock')), false);
    } finally {
      await rm(sandbox.root, { recursive: true, force: true });
    }
  }
});

const powershellConcurrencyHarness = String.raw`
$ErrorActionPreference = 'Stop'
$tokens = $null
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:TEST_INSTALLER, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) { throw 'The PowerShell installer has parse errors.' }
$definitions = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)
foreach ($definition in $definitions) { . ([scriptblock]::Create($definition.Extent.Text)) }

$work = Join-Path $env:TEST_ROOT 'ps-work'
New-Item -ItemType Directory -Path $work | Out-Null

$first = Open-InstallLock -InstallRoot $work
$blocked = $false
try { $second = Open-InstallLock -InstallRoot $work } catch { $blocked = $true }
if (-not $blocked) { throw 'A second installer acquired the lock.' }
$first.Dispose()
$retry = Open-InstallLock -InstallRoot $work
$retry.Dispose()

$target = Join-Path $work 'target.exe'
$backup = Join-Path $work 'backup.exe'
$external = Join-Path $work 'external.exe'
[IO.File]::WriteAllText($target, 'new-bytes')
$state = Get-InstallFileState -LiteralPath $target
[IO.File]::WriteAllText($backup, 'old-bytes')
$rollback = Restore-InstallChanges -Changes @(@{ Path = $target; Backup = $backup; State = $state })
if ($rollback.Conflict -or @($rollback.Residual).Count) { throw 'A clean change did not roll back.' }
if ([IO.File]::ReadAllText($target) -ne 'old-bytes') { throw 'The previous file was not restored.' }

$deleteTarget = Join-Path $work 'delete.exe'
$missingBackup = Join-Path $work 'missing-backup.exe'
[IO.File]::WriteAllText($deleteTarget, 'fresh-bytes')
$state = Get-InstallFileState -LiteralPath $deleteTarget
$rollback = Restore-InstallChanges -Changes @(@{ Path = $deleteTarget; Backup = $missingBackup; State = $state })
if ($rollback.Conflict -or @($rollback.Residual).Count) { throw 'A fresh file did not roll back.' }
if (Test-Path -LiteralPath $deleteTarget) { throw 'The fresh file was not removed.' }

[IO.File]::WriteAllText($target, 'installed-bytes')
$state = Get-InstallFileState -LiteralPath $target
[IO.File]::WriteAllText($backup, 'old-bytes')
[IO.File]::WriteAllText($external, 'installed-bytes')
[IO.File]::Delete($target)
[IO.File]::Move($external, $target)
$rollback = Restore-InstallChanges -Changes @(@{ Path = $target; Backup = $backup; State = $state })
if (-not $rollback.Conflict -or @($rollback.Residual).Count) { throw 'An external replacement was not reported as a conflict.' }
if ([IO.File]::ReadAllText($target) -ne 'installed-bytes') { throw 'The external file was overwritten.' }
if ([IO.File]::ReadAllText($backup) -ne 'old-bytes') { throw 'The recovery backup was lost.' }
Write-Output 'POWERSHELL_CONCURRENCY_OK'
`;

test(
  'PowerShell installer lock and ownership rollback keep external changes',
  { skip: powershellSkip },
  async () => {
    const sandbox = await createSandbox({ '1.0.1': 'ok' });
    try {
      const script = path.join(sandbox.root, 'concurrency.ps1');
      await writeFile(script, powershellConcurrencyHarness);
      const result = spawnSync(
        powershellExecutable!,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            TEST_INSTALLER: psInstaller,
            TEST_ROOT: sandbox.root,
          },
        },
      );
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /POWERSHELL_CONCURRENCY_OK/);
    } finally {
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);
