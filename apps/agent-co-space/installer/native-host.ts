import { randomBytes } from 'node:crypto';
import { execFile as execFileCallback, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  access,
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { NATIVE_HOST_NAME } from '../native-host-config.ts';

const execFile = promisify(execFileCallback);
const require = createRequire(import.meta.url);
const extensionIdPattern = /^[a-p]{32}$/;
const seaFuse = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:0';

/** Install a versioned Native Messaging Host and register it with Chrome for this user. */
export async function installNativeHost(
  companionRoot: string,
  extensionId: string,
  companionVersion: string,
  runtimeExecutable = process.execPath,
): Promise<string> {
  if (!extensionIdPattern.test(extensionId))
    throw new Error('A valid Chrome extension ID is required.');
  if (!path.isAbsolute(runtimeExecutable) || !(await fileExists(runtimeExecutable)))
    throw new Error('The CoSpace Node.js runtime must be an existing absolute path.');
  const hostRoot =
    process.platform === 'win32'
      ? path.join(
          process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'),
          'CoSpace',
          'native-host',
        )
      : path.join(os.homedir(), '.cospace-browser-bridge', 'native-host');
  const hostDirectory = path.join(hostRoot, `${companionVersion}-node-v${process.versions.node}`);
  await mkdir(hostDirectory, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    await chmod(hostRoot, 0o700);
    await chmod(hostDirectory, 0o700);
  }
  const hostScript = path.join(hostDirectory, 'host.mjs');
  const runtimeConfigPath = path.join(hostDirectory, 'runtime-path.json');
  const launcherPath =
    process.platform === 'win32'
      ? path.join(hostDirectory, 'cospace-native-host.exe')
      : path.join(hostDirectory, 'cospace-native-host');
  const previousRuntime = await readRuntimePath(runtimeConfigPath);
  await copyFile(path.join(companionRoot, 'dist/native-host/host.mjs'), hostScript);

  if (process.platform === 'win32') {
    if ((await fileExists(launcherPath)) && previousRuntime !== runtimeExecutable)
      throw new Error('The existing Windows Native Host uses a different Node.js runtime.');
    if (!(await fileExists(launcherPath)) || previousRuntime !== runtimeExecutable) {
      const seaMain = path.join(companionRoot, 'native-host-sea-main.cjs');
      await buildWindowsHost(runtimeExecutable, seaMain, hostDirectory, launcherPath);
    }
    await writeFile(runtimeConfigPath, `${JSON.stringify({ runtimeExecutable })}\n`, {
      mode: 0o600,
    });
  } else {
    await writeFile(
      launcherPath,
      `#!/bin/sh\nexec ${quoteShell(runtimeExecutable)} ${quoteShell(hostScript)} "$@"\n`,
      { mode: 0o700 },
    );
    await chmod(launcherPath, 0o700);
  }

  const manifest = {
    name: NATIVE_HOST_NAME,
    description: 'CoSpace browser review bridge',
    path: launcherPath,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
  const manifestPath = await writeManifest(manifest);
  if (process.platform === 'win32') {
    await execFile(
      'reg.exe',
      [
        'add',
        `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
        '/ve',
        '/t',
        'REG_SZ',
        '/d',
        manifestPath,
        '/f',
      ],
      { windowsHide: true },
    );
  }
  await removeObsoleteHostDirectories(hostRoot, hostDirectory);
  return manifestPath;
}

async function buildWindowsHost(
  runtimeExecutable: string,
  seaMain: string,
  hostDirectory: string,
  launcherPath: string,
): Promise<void> {
  const temporaryDirectory = path.join(hostDirectory, `.build-${randomBytes(6).toString('hex')}`);
  const blobPath = path.join(temporaryDirectory, 'cospace-native-host.blob');
  const configPath = path.join(temporaryDirectory, 'sea-config.json');
  const stagedExecutable = path.join(temporaryDirectory, 'cospace-native-host.exe');
  await mkdir(temporaryDirectory, { recursive: true });
  try {
    await writeFile(
      configPath,
      `${JSON.stringify({ main: seaMain, output: blobPath, disableExperimentalSEAWarning: true }, null, 2)}\n`,
    );
    await execFile(runtimeExecutable, ['--experimental-sea-config', configPath], {
      windowsHide: true,
    });
    await copyFile(runtimeExecutable, stagedExecutable);
    await execFile(
      runtimeExecutable,
      [
        require.resolve('postject/dist/cli.js'),
        stagedExecutable,
        'NODE_SEA_BLOB',
        blobPath,
        '--sentinel-fuse',
        seaFuse,
      ],
      { windowsHide: true },
    );
    await rename(stagedExecutable, launcherPath);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function readRuntimePath(configPath: string): Promise<string | undefined> {
  try {
    const value: unknown = JSON.parse(await readFile(configPath, 'utf8'));
    return isRecord(value) && typeof value.runtimeExecutable === 'string'
      ? value.runtimeExecutable
      : undefined;
  } catch {
    return undefined;
  }
}

async function removeObsoleteHostDirectories(
  hostRoot: string,
  currentDirectory: string,
): Promise<void> {
  const entries = await readdir(hostRoot, { withFileTypes: true });
  const obsolete: string[] = [];
  for (const entry of entries) {
    const directory = path.join(hostRoot, entry.name);
    if (
      !entry.isDirectory() ||
      directory === currentDirectory ||
      !/^(?:\d+\.\d+\.\d+(?:-[\w.-]+)?|legacy)(?:-node-v\d+\.\d+\.\d+)?$/.test(entry.name)
    )
      continue;
    if (
      (await fileExists(path.join(directory, 'host.mjs'))) ||
      (await fileExists(path.join(directory, 'cospace-native-host'))) ||
      (await fileExists(path.join(directory, 'cospace-native-host.exe')))
    )
      obsolete.push(directory);
  }
  await Promise.all(obsolete.map((directory) => removeHostDirectory(directory)));
}

async function removeHostDirectory(directory: string): Promise<void> {
  if (process.platform !== 'win32') {
    await rm(directory, { recursive: true, force: true });
    return;
  }
  const cleanup = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Start-Sleep -Seconds 3; for ($i = 0; $i -lt 120; $i++) { try { Remove-Item -LiteralPath $env:COSPACE_HOST_VERSION_REMOVE_PATH -Recurse -Force -ErrorAction Stop; break } catch { Start-Sleep -Seconds 1 } }',
    ],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, COSPACE_HOST_VERSION_REMOVE_PATH: directory },
    },
  );
  cleanup.unref();
}

function quoteShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** Remove only the Chrome registration and versioned host files owned by CoSpace. */
export async function uninstallNativeHost(): Promise<boolean> {
  const manifestDirectory =
    process.platform === 'win32'
      ? path.join(
          process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'),
          'CoSpace',
          'NativeMessagingHosts',
        )
      : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts')
        : path.join(os.homedir(), '.config/google-chrome/NativeMessagingHosts');
  const manifestPath = path.join(manifestDirectory, `${NATIVE_HOST_NAME}.json`);
  const hostRoot =
    process.platform === 'win32'
      ? path.join(
          process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'),
          'CoSpace',
          'native-host',
        )
      : path.join(os.homedir(), '.cospace-browser-bridge', 'native-host');
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    if (!isMissing(error)) return false;
    if (process.platform === 'win32') {
      const key = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`;
      try {
        const { stdout } = await execFile('reg.exe', ['query', key, '/ve'], { windowsHide: true });
        if (!stdout.includes(manifestPath)) return false;
        await execFile('reg.exe', ['delete', key, '/f'], { windowsHide: true });
      } catch {
        return false;
      }
    }
    await removeHostFiles(hostRoot);
    return false;
  }
  if (
    !isRecord(manifest) ||
    manifest.name !== NATIVE_HOST_NAME ||
    typeof manifest.path !== 'string'
  )
    return false;
  const relativeHostPath = path.relative(hostRoot, manifest.path);
  if (!relativeHostPath || relativeHostPath.startsWith('..') || path.isAbsolute(relativeHostPath))
    return false;
  if (process.platform === 'win32') {
    const key = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`;
    const { stdout } = await execFile('reg.exe', ['query', key, '/ve'], { windowsHide: true });
    if (!stdout.includes(manifestPath)) return false;
    await execFile('reg.exe', ['delete', key, '/f'], { windowsHide: true });
  }
  await rm(manifestPath, { force: true });
  await removeHostFiles(hostRoot);
  return true;
}

async function removeHostFiles(hostRoot: string): Promise<void> {
  if (process.platform !== 'win32') {
    await rm(hostRoot, { recursive: true, force: true });
    return;
  }
  const cleanup = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Start-Sleep -Seconds 3; for ($i = 0; $i -lt 120; $i++) { try { Remove-Item -LiteralPath $env:COSPACE_HOST_REMOVE_PATH -Recurse -Force -ErrorAction Stop; break } catch { Start-Sleep -Seconds 1 } }',
    ],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, COSPACE_HOST_REMOVE_PATH: hostRoot },
    },
  );
  cleanup.unref();
}

async function writeManifest(manifest: {
  name: string;
  description: string;
  path: string;
  type: string;
  allowed_origins: string[];
}): Promise<string> {
  const directory =
    process.platform === 'win32'
      ? path.join(
          process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'),
          'CoSpace',
          'NativeMessagingHosts',
        )
      : process.platform === 'darwin'
        ? path.join(os.homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts')
        : path.join(os.homedir(), '.config/google-chrome/NativeMessagingHosts');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const manifestPath = path.join(directory, `${manifest.name}.json`);
  const temporaryPath = `${manifestPath}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    await rename(temporaryPath, manifestPath);
  } finally {
    await rm(temporaryPath, { force: true });
  }
  return manifestPath;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isMissing(error: unknown): error is NodeJS.ErrnoException {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}
