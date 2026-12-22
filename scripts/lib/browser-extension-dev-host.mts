import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEBUG_NATIVE_HOST_NAME } from '../../apps/browser-extension/native-host-config.ts';

export const DEBUG_NATIVE_HOST_MANIFEST = `${DEBUG_NATIVE_HOST_NAME}.json`;

export interface BrowserHostLocation {
  root: string;
  directory: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Derive the unpacked extension id from the manifest's stable development key. */
export function extensionIdFromManifest(manifest: unknown): string {
  if (!isRecord(manifest) || typeof manifest.key !== 'string')
    throw new Error('Browser extension manifest has no stable development key.');
  const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex');
  return digest
    .slice(0, 32)
    .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
}

/** Native Messaging registration that only a debug extension build can use. */
export function debugHostManifest(home: string, extensionId: string): string {
  return `${JSON.stringify(
    {
      name: DEBUG_NATIVE_HOST_NAME,
      description: 'CoSpace development',
      type: 'stdio',
      path: path.join(home, 'companion'),
      allowed_origins: [`chrome-extension://${extensionId}/`],
    },
    null,
    2,
  )}\n`;
}

/** Write one registration atomically so a browser never reads a partial manifest. */
export async function writeHostManifest(directory: string, content: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, DEBUG_NATIVE_HOST_MANIFEST);
  const temp = path.join(directory, `.${DEBUG_NATIVE_HOST_MANIFEST}.${process.pid}.tmp`);
  await writeFile(temp, content, { mode: 0o600 });
  await rename(temp, target);
}

/** Existing Chromium-family user data roots that carry Native Messaging registrations. */
export function browserHostLocations(
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  userHome = os.homedir(),
): BrowserHostLocation[] {
  if (platform === 'linux') {
    const config = env.XDG_CONFIG_HOME || path.join(userHome, '.config');
    return ['google-chrome', 'chromium', 'microsoft-edge', 'BraveSoftware/Brave-Browser'].map(
      (name) => {
        const root = path.join(config, name);
        return { root, directory: path.join(root, 'NativeMessagingHosts') };
      },
    );
  }
  if (platform === 'darwin') {
    const support = path.join(userHome, 'Library/Application Support');
    return ['Google/Chrome', 'Chromium', 'Microsoft Edge', 'BraveSoftware/Brave-Browser'].map(
      (name) => {
        const root = path.join(support, name);
        return { root, directory: path.join(root, 'NativeMessagingHosts') };
      },
    );
  }
  return [];
}

async function directoryExists(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}

/** Register the debug-only Host for browsers the user already runs. */
export async function registerDebugHostInBrowserProfiles(
  home: string,
  extensionId: string,
  locations: BrowserHostLocation[] = browserHostLocations(),
): Promise<string[]> {
  const content = debugHostManifest(home, extensionId);
  const written: string[] = [];
  for (const location of locations) {
    if (!(await directoryExists(location.root))) continue;
    await writeHostManifest(location.directory, content);
    written.push(path.join(location.directory, DEBUG_NATIVE_HOST_MANIFEST));
  }
  return written;
}

/** Remove only the debug registration that points at this run's launcher. */
export async function unregisterDebugHostInBrowserProfiles(
  home: string,
  locations: BrowserHostLocation[] = browserHostLocations(),
): Promise<string[]> {
  const expectedLauncher = path.join(home, 'companion');
  const removed: string[] = [];
  for (const location of locations) {
    if (!(await directoryExists(location.root))) continue;
    const target = path.join(location.directory, DEBUG_NATIVE_HOST_MANIFEST);
    try {
      const parsed: unknown = JSON.parse(await readFile(target, 'utf8'));
      if (
        !isRecord(parsed) ||
        parsed.name !== DEBUG_NATIVE_HOST_NAME ||
        parsed.path !== expectedLauncher
      )
        continue;
      const targetStat = await lstat(target);
      if (!targetStat.isFile()) continue;
      await rm(target, { force: true });
      removed.push(target);
    } catch {
      // Missing or foreign files are left untouched.
    }
  }
  return removed;
}
