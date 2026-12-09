import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  access,
  copyFile,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NATIVE_HOST_NAME } from '../apps/agent-co-space/native-host-config.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configPath = path.join(os.homedir(), '.workbuddy', 'mcp.json');
const serverName = 'cospace-browser-test';
const debugEntry = path.join(root, 'apps/agent-co-space/bin/cospace-agent-space.ts');
const debugRuntime = path.join(root, 'apps/agent-co-space/dist/mcp-entry.mjs');
const debugHost = path.join(root, 'apps/agent-co-space/dist/native-host/host.mjs');
const extensionManifest = path.join(root, 'apps/browser-extension/manifest.json');
const hostHome = path.join(os.homedir(), '.cospace-browser-bridge/native-host');
const minimumVersion: [number, number, number] = [22, 22, 2];

function parseVersion(versionText: string): [number, number, number] | null {
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(versionText);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return Number.isFinite(major) && Number.isFinite(minor) && Number.isFinite(patch)
    ? [major, minor, patch]
    : null;
}

function nodeVersion(executable: string): [number, number, number] | null {
  const result = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (result.error || result.status !== 0) return null;
  return parseVersion(result.stdout.trim());
}

function supportsRuntime(version: [number, number, number] | null): boolean {
  if (!version) return false;
  const [major, minor, patch] = version;
  const [minimumMajor, minimumMinor, minimumPatch] = minimumVersion;
  return (
    major > minimumMajor ||
    (major === minimumMajor &&
      (minor > minimumMinor || (minor === minimumMinor && patch >= minimumPatch)))
  );
}

async function chooseNode(existingCommand: string | null | undefined): Promise<string> {
  const runtimeRoot = path.join(os.homedir(), '.workbuddy/binaries/node');
  const candidates = [path.join(runtimeRoot, 'current/bin/node')];
  try {
    const versions = (await readdir(path.join(runtimeRoot, 'versions')))
      .filter((name: string) => /^\d+\.\d+\.\d+$/.test(name))
      .sort((a: string, b: string) => {
        const left = parseVersion(a);
        const right = parseVersion(b);
        if (!left || !right) return 0;
        for (let index = 0; index < 3; index += 1) {
          const leftPart = left[index];
          const rightPart = right[index];
          if (leftPart === undefined || rightPart === undefined) continue;
          if (leftPart !== rightPart) return rightPart - leftPart;
        }
        return 0;
      });
    candidates.push(
      ...versions.map((version) => path.join(runtimeRoot, 'versions', version, 'bin/node')),
    );
  } catch {}
  if (existingCommand) candidates.push(existingCommand);
  candidates.push(process.execPath);
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (!path.isAbsolute(candidate)) continue;
    try {
      await access(candidate);
    } catch {
      continue;
    }
    if (supportsRuntime(nodeVersion(candidate))) return candidate;
  }
  throw new Error('No Node.js >=22.22.2 runtime is available for Workbuddy MCP.');
}

async function updateConfig() {
  await access(debugEntry);
  await access(debugRuntime);
  await access(debugHost);
  let source: string;
  let currentStat;
  try {
    [source, currentStat] = await Promise.all([readFile(configPath, 'utf8'), stat(configPath)]);
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
      source = '{\n  "mcpServers": {}\n}\n';
      currentStat = { mode: 0o600 };
    } else {
      throw error;
    }
  }

  let config: Record<string, unknown>;
  try {
    config = JSON.parse(source);
  } catch {
    throw new Error('Workbuddy mcp.json is not valid JSON; left it unchanged.');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config))
    throw new Error('Workbuddy mcp.json must contain a JSON object.');
  const serversValue = config.mcpServers;
  if (
    serversValue !== undefined &&
    (!serversValue || typeof serversValue !== 'object' || Array.isArray(serversValue))
  )
    throw new Error('Workbuddy mcp.json has an invalid mcpServers value; left it unchanged.');
  const servers = serversValue ?? {};

  const entries = servers as Record<string, Record<string, unknown> | undefined>;
  const previous = entries[serverName];
  const command = await chooseNode(typeof previous?.command === 'string' ? previous.command : null);
  const args = [debugEntry, 'mcp'];
  const priorRuntime =
    previous?.runtime && typeof previous.runtime === 'object'
      ? (previous.runtime as Record<string, unknown>)
      : {};
  const runtime = { ...priorRuntime, type: 'node', version: '>=22.22.2' };
  if (
    previous?.command === command &&
    JSON.stringify(previous?.args) === JSON.stringify(args) &&
    priorRuntime.type === runtime.type &&
    priorRuntime.version === runtime.version
  ) {
    console.log(
      `[dev:browser-extension] Workbuddy MCP “${serverName}” already points to the local debug build.`,
    );
    return command;
  }

  const next = {
    ...config,
    mcpServers: {
      ...servers,
      [serverName]: {
        ...(previous && typeof previous === 'object' ? previous : {}),
        command,
        args,
        runtime,
      },
    },
  };
  const stamp = new Date().toISOString().replaceAll(':', '').replaceAll('.', '-');
  const backupPath = `${configPath}.cospace-debug-backup-${stamp}`;
  const tempPath = `${configPath}.cospace-debug-${process.pid}.tmp`;
  await copyFile(configPath, backupPath);
  const file = await open(tempPath, 'wx', currentStat.mode & 0o777);
  try {
    await file.writeFile(`${JSON.stringify(next, null, 2)}\n`, 'utf8');
    await file.chmod(currentStat.mode & 0o777);
    await file.close();
    await rename(tempPath, configPath);
  } catch (error: unknown) {
    await file.close().catch(() => {});
    await rm(tempPath, { force: true });
    throw error;
  }
  console.log(
    `[dev:browser-extension] Workbuddy MCP “${serverName}” now points to the local debug build; restart that MCP server to load it.`,
  );
  return command;
}

function nativeHostRegistrationPath() {
  if (process.platform === 'linux')
    return path.join(
      os.homedir(),
      '.config/google-chrome/NativeMessagingHosts',
      `${NATIVE_HOST_NAME}.json`,
    );
  if (process.platform === 'darwin')
    return path.join(
      os.homedir(),
      'Library/Application Support/Google/Chrome/NativeMessagingHosts',
      `${NATIVE_HOST_NAME}.json`,
    );
  return null;
}

async function refreshNativeHost(command: string): Promise<void> {
  const registrationPath = nativeHostRegistrationPath();
  if (!registrationPath) {
    console.warn(
      '[dev:browser-extension] automatic Native Messaging Host refresh is supported on Chrome for Linux/macOS only.',
    );
    return;
  }
  let manifest: Record<string, unknown>;
  try {
    const source = await readFile(registrationPath, 'utf8');
    const parsed: unknown = JSON.parse(source);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    manifest = parsed as Record<string, unknown>;
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      manifest = {};
    } else {
      throw new Error('Chrome Native Messaging Host registration is invalid; left it unchanged.');
    }
  }
  const expectedPath = path.join(hostHome, 'host');
  const isManaged = manifest.name === NATIVE_HOST_NAME && manifest.path === expectedPath;
  if (manifest.name && !isManaged) {
    console.warn(
      '[dev:browser-extension] Chrome Native Messaging registration is not the managed CoSpace host; skipped Host replacement.',
    );
    return;
  }
  const parsedExtensionManifest: unknown = JSON.parse(await readFile(extensionManifest, 'utf8'));
  if (
    !parsedExtensionManifest ||
    typeof parsedExtensionManifest !== 'object' ||
    Array.isArray(parsedExtensionManifest)
  )
    throw new Error('Browser extension manifest is invalid.');
  const publicKey = (parsedExtensionManifest as Record<string, unknown>).key;
  if (typeof publicKey !== 'string')
    throw new Error('Browser extension manifest has no stable development key.');
  const digest = createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex');
  const extensionId = digest
    .slice(0, 32)
    .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
  const result = spawnSync(command, [debugEntry, 'install-host', extensionId], {
    cwd: root,
    stdio: 'inherit',
    timeout: 15000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `local Native Messaging Host install exited with ${result.status ?? result.signal}`,
    );
  console.log(
    `[dev:browser-extension] Chrome Native Messaging Host installed/refreshed for extension ${extensionId}; reload CoSpace to reconnect.`,
  );
}

async function configureLocalDebug() {
  const command = (await updateConfig()) || (await chooseNode(null));
  await refreshNativeHost(command);
}

configureLocalDebug().catch((error: unknown) => {
  console.error(
    `[dev:browser-extension] Workbuddy MCP setup failed: ${error instanceof Error ? error.message : 'unexpected failure'}`,
  );
  process.exitCode = 1;
});
