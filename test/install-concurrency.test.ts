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

type BinaryMode = 'ok' | 'fail' | 'pause-fail' | 'pause-once-fail';

function fakeBinaryScript(version: string, mode: BinaryMode): string {
  const register = `if [ -n "$COSPACE_TEST_REGISTRATION" ]; then
  printf '%s\\n' '${version}' > "$COSPACE_TEST_REGISTRATION"
fi
exit 0`;
  if (mode === 'ok') return `#!/bin/sh\n${register}\n`;
  if (mode === 'fail') return '#!/bin/sh\nexit 1\n';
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
  extraEnv: Record<string, string>;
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
  const pins: string[] = [];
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

    pins.push([version, archiveName, digest(await readFile(archive)), digest(desired)].join('|'));
    const skill = path.join(versionDir, 'skills/cospace-review/SKILL.md');
    await mkdir(path.dirname(skill), { recursive: true });
    await writeFile(skill, desired);
    await writeFile(`${skill}.sha256`, `${digest(desired)}  SKILL.md\n`);
  }

  await writeFile(
    path.join(rootDir, 'install.sh'),
    (await readFile(installer, 'utf8')).replace('__COSPACE_INSTALL_PINS__', pins.join('\n')),
  );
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
    extraEnv: {},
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
    ...sandbox.extraEnv,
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
    [path.join(sandbox.root, 'install.sh'), '--version', version, '--extension-id', EXTENSION_ID],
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
  const child = spawn(
    'sh',
    [path.join(sandbox.root, 'install.sh'), '--version', version, '--extension-id', EXTENSION_ID],
    {
      env: installerEnv(sandbox),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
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

test(
  'a stale or empty installer lock is reclaimed, while an unsafe lock is preserved',
  { skip },
  async () => {
    const deadSandbox = await createSandbox({ '1.0.1': 'ok' });
    try {
      const lockDir = path.join(deadSandbox.installRoot, '.install.lock');
      await mkdir(lockDir, { recursive: true });
      await writeFile(path.join(lockDir, `owner.${deadProcessId()}.0`), 'owner\n');
      const result = runInstall(deadSandbox, '1.0.1');
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        await entryTarget(deadSandbox),
        path.join(deadSandbox.installRoot, 'versions/1.0.1/cospace-companion'),
      );
      assert.equal(await exists(lockDir), false);
    } finally {
      await rm(deadSandbox.root, { recursive: true, force: true });
    }

    const emptySandbox = await createSandbox({ '1.0.1': 'ok' });
    try {
      const lockDir = path.join(emptySandbox.installRoot, '.install.lock');
      await mkdir(lockDir, { recursive: true });
      const result = runInstall(emptySandbox, '1.0.1');
      assert.equal(result.status, 0, result.stderr);
      assert.equal(await exists(lockDir), false);
    } finally {
      await rm(emptySandbox.root, { recursive: true, force: true });
    }

    const unsafeSandbox = await createSandbox({ '1.0.1': 'ok' });
    try {
      const lockDir = path.join(unsafeSandbox.installRoot, '.install.lock');
      await mkdir(lockDir, { recursive: true });
      await writeFile(path.join(lockDir, 'unexpected-entry'), 'foreign\n');
      const result = runInstall(unsafeSandbox, '1.0.1');
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /unsafe installation lock/);
      assert.equal(await exists(path.join(lockDir, 'unexpected-entry')), true);
      assert.equal(await exists(unsafeSandbox.entry), false);
    } finally {
      await rm(unsafeSandbox.root, { recursive: true, force: true });
    }
  },
);

test(
  'concurrent reclaimers of one stale lock let at most one installer enter',
  { skip },
  async () => {
    const sandbox = await createSandbox({ '1.0.0': 'pause-fail' });
    const target100 = path.join(sandbox.installRoot, 'versions/1.0.0/cospace-companion');
    const lockDir = path.join(sandbox.installRoot, '.install.lock');
    const runs: PausedInstall[] = [];
    try {
      await mkdir(lockDir, { recursive: true });
      await writeFile(path.join(lockDir, `owner.${deadProcessId()}.0`), 'owner\n');
      const exited = new Set<number>();
      for (let index = 0; index < 4; index += 1) {
        const run = startPausedInstall(sandbox, '1.0.0');
        runs.push(run);
        void run.result.then(() => exited.add(index));
      }
      await waitForFile(path.join(sandbox.sync, 'ready-1.0.0'), 20_000);
      const deadline = Date.now() + 20_000;
      while (exited.size < 3) {
        if (Date.now() > deadline) {
          throw new Error(
            `Only ${exited.size} competing installers exited; the lock did not exclude them.`,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(exited.size, 3);
      const winnerIndex = runs.findIndex((_, index) => !exited.has(index));
      assert.ok(winnerIndex >= 0);
      assert.equal(await entryTarget(sandbox), target100);
      assert.equal((await lstat(lockDir)).isDirectory(), true);
      const entries = await readdir(lockDir);
      assert.equal(entries.length, 1);
      assert.match(entries[0]!, /^owner\.\d+\.[0-9A-Za-z]+$/u);

      const winner = await releasePausedInstall(sandbox, '1.0.0', runs[winnerIndex]!);
      assert.notEqual(winner.status, 0);
      assert.match(winner.stderr, /Binary and entry rolled back/);
      const results = await Promise.all(runs.map((run) => run.result));
      assert.equal(
        results.filter((result) => /Binary and entry rolled back/.test(result.stderr)).length,
        1,
      );
      for (const result of results) {
        assert.notEqual(result.status, 0);
        if (!/Binary and entry rolled back/.test(result.stderr)) {
          assert.match(
            result.stderr,
            /another CoSpace installation is already running|installation lock changed while acquiring it|could not acquire the installation lock/,
          );
        }
        assert.doesNotMatch(result.stderr, /changed outside this installation/);
      }
      assert.equal(await entryTarget(sandbox), null);
      assert.equal(await exists(target100), false);
      assert.equal(await exists(lockDir), false);
    } finally {
      for (const run of runs) {
        await stopPausedInstall(sandbox, '1.0.0', run);
      }
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

test(
  'external writes at the commit boundary are not adopted as transaction output',
  { skip },
  async () => {
    const sandbox = await createSandbox({ '1.0.0': 'fail' });
    const target090 = path.join(sandbox.installRoot, 'versions/0.9.0/cospace-companion');
    const target100 = path.join(sandbox.installRoot, 'versions/1.0.0/cospace-companion');
    const externalTarget = path.join(sandbox.installRoot, 'versions/9.9.9/external');
    const boundaryBytes = path.join(sandbox.root, 'boundary-bytes');
    const realMv = spawnSync('sh', ['-c', 'command -v mv'], { encoding: 'utf8' }).stdout.trim();
    try {
      assert.ok(realMv, 'the boundary test needs mv');
      await externalInstall(sandbox, '0.9.0', 'old-0.9.0-bytes\n', '0.9.0');
      await mkdir(path.dirname(externalTarget), { recursive: true });
      await writeFile(externalTarget, 'external-target\n');
      await writeFile(boundaryBytes, fakeBinaryScript('1.0.0', 'fail'));
      sandbox.extraEnv.COSPACE_TEST_BOUNDARY_BYTES = boundaryBytes;
      sandbox.extraEnv.COSPACE_TEST_BOUNDARY_ENTRY_TARGET = externalTarget;

      const shimMv = `#!/bin/sh
REAL_MV="${realMv}"
dest=
for arg in "$@"; do dest=$arg; done
is_target=no
is_entry=no
case "$dest" in
  */versions/*/cospace-companion) is_target=yes ;;
  */bin/cospace-companion) is_entry=yes ;;
esac
"$REAL_MV" "$@" || exit $?
if [ "$is_target" = yes ] && [ ! -f "$COSPACE_TEST_SYNC/boundary-target" ]; then
  : > "$COSPACE_TEST_SYNC/boundary-target"
  cp "$COSPACE_TEST_BOUNDARY_BYTES" "$dest.boundary.tmp" || exit 1
  "$REAL_MV" -f "$dest.boundary.tmp" "$dest" || exit 1
fi
if [ "$is_entry" = yes ] && [ ! -f "$COSPACE_TEST_SYNC/boundary-entry" ]; then
  : > "$COSPACE_TEST_SYNC/boundary-entry"
  ln -s "$COSPACE_TEST_BOUNDARY_ENTRY_TARGET" "$dest.boundary.tmp" || exit 1
  "$REAL_MV" -f "$dest.boundary.tmp" "$dest" || exit 1
fi
exit 0
`;
      const shimPath = path.join(sandbox.root, 'shim/mv');
      await writeFile(shimPath, shimMv);
      await chmod(shimPath, 0o755);

      const failed = runInstall(sandbox, '1.0.0');
      assert.notEqual(failed.status, 0);
      assert.equal((failed.stderr.match(/changed outside this installation/g) ?? []).length, 2);
      assert.match(failed.stderr, /recovery backups:/);
      assert.match(failed.stderr, /Skill not run/);
      assert.equal(await exists(path.join(sandbox.sync, 'boundary-target')), true);
      assert.equal(await exists(path.join(sandbox.sync, 'boundary-entry')), true);
      assert.equal(await readFile(target100, 'utf8'), fakeBinaryScript('1.0.0', 'fail'));
      assert.equal(await entryTarget(sandbox), externalTarget);
      assert.equal(await readFile(sandbox.registration, 'utf8'), '0.9.0\n');
      assert.equal(await skillInstalled(sandbox), false);
      const kept = await journals(sandbox);
      assert.equal(kept.length, 1);
      assert.equal(await readlink(path.join(kept[0]!, 'entry')), target090);
    } finally {
      await rm(sandbox.root, { recursive: true, force: true });
    }
  },
);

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
if ($rollback.Conflict -or @($rollback.Residual).Count) {
  throw "A clean change did not roll back: conflict=$($rollback.Conflict); residual=$($rollback.Residual -join '; ')"
}
if ([IO.File]::ReadAllText($target) -ne 'old-bytes') { throw 'The previous file was not restored.' }
if (Test-Path -LiteralPath $backup) { throw 'The previous file backup was not moved by the restore.' }

$deleteTarget = Join-Path $work 'delete.exe'
$missingBackup = Join-Path $work 'missing-backup.exe'
[IO.File]::WriteAllText($deleteTarget, 'fresh-bytes')
$state = Get-InstallFileState -LiteralPath $deleteTarget
$rollback = Restore-InstallChanges -Changes @(@{ Path = $deleteTarget; Backup = $missingBackup; State = $state })
if ($rollback.Conflict -or @($rollback.Residual).Count) {
  throw "A fresh file did not roll back: conflict=$($rollback.Conflict); residual=$($rollback.Residual -join '; ')"
}
if (Test-Path -LiteralPath $deleteTarget) { throw 'The fresh file was not removed.' }

[IO.File]::WriteAllText($target, 'installed-bytes')
$state = Get-InstallFileState -LiteralPath $target
$sameWrite = (Get-Item -LiteralPath $target -Force).LastWriteTimeUtc
[IO.File]::WriteAllText($backup, 'old-bytes')
[IO.File]::WriteAllText($external, 'installed-bytes')
[IO.File]::SetLastWriteTimeUtc($external, $sameWrite)
[IO.File]::Delete($target)
[IO.File]::Move($external, $target)

$entry = Join-Path $work 'entry.exe'
$entryBackup = Join-Path $work 'entry-backup.exe'
$entryExternal = Join-Path $work 'entry-external.exe'
[IO.File]::WriteAllText($entry, 'installed-bytes')
$entryState = Get-InstallFileState -LiteralPath $entry
$entrySameWrite = (Get-Item -LiteralPath $entry -Force).LastWriteTimeUtc
[IO.File]::WriteAllText($entryBackup, 'old-entry')
[IO.File]::WriteAllText($entryExternal, 'installed-bytes')
[IO.File]::SetLastWriteTimeUtc($entryExternal, $entrySameWrite)
[IO.File]::Delete($entry)
[IO.File]::Move($entryExternal, $entry)

$rollback = Restore-InstallChanges -Changes @(
  @{ Path = $target; Backup = $backup; State = $state },
  @{ Path = $entry; Backup = $entryBackup; State = $entryState }
)
if (-not $rollback.Conflict -or @($rollback.Residual).Count) {
  throw "Same-content same-timestamp replacements were not reported as conflicts: conflict=$($rollback.Conflict); residual=$($rollback.Residual -join '; ')"
}
if ([IO.File]::ReadAllText($target) -ne 'installed-bytes') { throw 'The external target file was overwritten.' }
if ([IO.File]::ReadAllText($entry) -ne 'installed-bytes') { throw 'The external entry file was overwritten.' }
if ([IO.File]::ReadAllText($backup) -ne 'old-bytes') { throw 'The target recovery backup was lost.' }
if ([IO.File]::ReadAllText($entryBackup) -ne 'old-entry') { throw 'The entry recovery backup was lost.' }

$retryTarget = Join-Path $work 'retry.exe'
$retryBackup = Join-Path $work 'retry-backup.exe'
[IO.File]::WriteAllText($retryTarget, 'retry-new')
$retryState = Get-InstallFileState -LiteralPath $retryTarget
[IO.File]::WriteAllText($retryBackup, 'retry-old')
$retryRollback = Restore-InstallChanges -Changes @(@{ Path = $retryTarget; Backup = $retryBackup; State = $retryState })
if ($retryRollback.Conflict -or @($retryRollback.Residual).Count) {
  throw "A retry restore did not roll back: conflict=$($retryRollback.Conflict); residual=$($retryRollback.Residual -join '; ')"
}
if ([IO.File]::ReadAllText($retryTarget) -ne 'retry-old') { throw 'The retry restore did not replace the file.' }

$candidate = Join-Path $work 'candidate.exe'
[IO.File]::WriteAllText($candidate, 'candidate-bytes')
$flowTarget = Join-Path $work 'flow-target.exe'
$flowEntry = Join-Path $work 'flow-entry.exe'
[IO.File]::WriteAllText($flowTarget, 'old-target')
[IO.File]::WriteAllText($flowEntry, 'old-entry')
$flowJournal = Join-Path $work 'flow-journal'
New-Item -ItemType Directory -Path $flowJournal | Out-Null
$flowChanges = @()
$flowIndex = 0
foreach ($destination in @($flowTarget, $flowEntry)) {
  $change = Install-CompanionFile -Candidate $candidate -Destination $destination -Journal $flowJournal -Index $flowIndex
  $flowChanges = @($change) + $flowChanges
  $flowIndex += 1
}
if ([IO.File]::ReadAllText($flowTarget) -ne 'candidate-bytes') { throw 'The existing target was not replaced.' }
if ([IO.File]::ReadAllText($flowEntry) -ne 'candidate-bytes') { throw 'The existing entry was not replaced.' }
$flowRollback = Restore-InstallChanges -Changes $flowChanges
if ($flowRollback.Conflict -or @($flowRollback.Residual).Count) {
  throw "A registration failure did not restore the existing files: conflict=$($flowRollback.Conflict); residual=$($flowRollback.Residual -join '; ')"
}
if ([IO.File]::ReadAllText($flowTarget) -ne 'old-target') { throw 'The previous target was not restored.' }
if ([IO.File]::ReadAllText($flowEntry) -ne 'old-entry') { throw 'The previous entry was not restored.' }
$flowChanges = @()
$flowIndex = 0
foreach ($destination in @($flowTarget, $flowEntry)) {
  $change = Install-CompanionFile -Candidate $candidate -Destination $destination -Journal $flowJournal -Index $flowIndex
  $flowChanges = @($change) + $flowChanges
  $flowIndex += 1
}
if ([IO.File]::ReadAllText($flowTarget) -ne 'candidate-bytes') { throw 'The retry did not replace the target.' }
if ([IO.File]::ReadAllText($flowEntry) -ne 'candidate-bytes') { throw 'The retry did not replace the entry.' }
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
