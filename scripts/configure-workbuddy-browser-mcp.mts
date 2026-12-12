import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configPath = path.join(os.homedir(), '.workbuddy', 'mcp.json');
const serverName = 'cospace-browser-test';
const nativeHostName = 'com.cospace.review_bridge';
const debugBinary = path.join(
  root,
  'apps/cospace-companion/target/release',
  process.platform === 'win32' ? 'cospace-companion.exe' : 'cospace-companion',
);
const extensionManifest = path.join(root, 'apps/browser-extension/manifest.json');
const legacyHostPath = path.join(os.homedir(), '.cospace-browser-bridge/native-host/host');

function installedCompanionPath(): string {
  const installRoot =
    process.platform === 'win32'
      ? path.join(
          process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData/Local'),
          'CoSpace/companion',
        )
      : process.platform === 'linux'
        ? path.join(
            process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'),
            'cospace-companion',
          )
        : path.join(os.homedir(), '.cospace-companion');
  return path.join(installRoot, 'bin', path.basename(debugBinary));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extensionId(manifest: unknown): string {
  if (!isRecord(manifest) || typeof manifest.key !== 'string')
    throw new Error('Browser extension manifest has no stable development key.');
  const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest('hex');
  return digest
    .slice(0, 32)
    .replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
}

async function replaceJson(filePath: string, value: unknown, mode: number): Promise<void> {
  const stamp = new Date().toISOString().replaceAll(':', '').replaceAll('.', '-');
  const backupPath = `${filePath}.cospace-debug-backup-${stamp}`;
  const tempPath = `${filePath}.cospace-debug-${process.pid}.tmp`;
  await copyFile(filePath, backupPath);
  const file = await open(tempPath, 'wx', mode & 0o777);
  try {
    await file.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await file.chmod(mode & 0o777);
    await file.close();
    await rename(tempPath, filePath);
  } catch (error: unknown) {
    await file.close().catch(() => {});
    await rm(tempPath, { force: true });
    throw error;
  }
}

async function updateWorkbuddyConfig(): Promise<void> {
  await access(debugBinary);
  let source: string;
  let mode: number;
  try {
    const file = await stat(configPath);
    [source, mode] = [await readFile(configPath, 'utf8'), file.mode];
  } catch (error: unknown) {
    if (!isRecord(error) || error.code !== 'ENOENT') throw error;
    await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
    source = '{\n  "mcpServers": {}\n}\n';
    mode = 0o600;
    await open(configPath, 'wx', mode).then((file) =>
      file.writeFile(source).then(() => file.close()),
    );
  }
  let config: unknown;
  try {
    config = JSON.parse(source);
  } catch {
    throw new Error('Workbuddy mcp.json is not valid JSON; left it unchanged.');
  }
  if (!isRecord(config)) throw new Error('Workbuddy mcp.json must contain a JSON object.');
  const serversValue = config.mcpServers;
  if (serversValue !== undefined && !isRecord(serversValue))
    throw new Error('Workbuddy mcp.json has an invalid mcpServers value; left it unchanged.');
  const servers = serversValue ?? {};
  const previous = servers[serverName];
  // The label is what the popup shows for this session. It must be written here:
  // an MCP client is not guaranteed to send `clientInfo` for the companion's
  // fallback, and the dev harness is the one place we know the caller's name.
  const args = ['mcp', '--agent', 'workbuddy'];
  if (
    isRecord(previous) &&
    previous.command === debugBinary &&
    JSON.stringify(previous.args) === JSON.stringify(args)
  ) {
    console.log(
      `[dev:browser-extension] Workbuddy MCP “${serverName}” already points to the Rust debug build with its agent label.`,
    );
    return;
  }
  const next = {
    ...config,
    mcpServers: {
      ...servers,
      [serverName]: {
        ...(isRecord(previous) ? previous : {}),
        command: debugBinary,
        args,
      },
    },
  };
  await replaceJson(configPath, next, mode);
  console.log(
    `[dev:browser-extension] Workbuddy MCP “${serverName}” now points to the Rust debug build.`,
  );
}

/** Every Chromium-family browser that keeps its own Native Messaging manifest. */
function chromiumHostDirectories(): { label: string; directory: string; create: boolean }[] {
  if (process.platform === 'linux') {
    const config = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    return [
      {
        label: 'Chrome',
        directory: path.join(config, 'google-chrome/NativeMessagingHosts'),
        create: true,
      },
      {
        label: 'Chromium',
        directory: path.join(config, 'chromium/NativeMessagingHosts'),
        create: false,
      },
      {
        label: 'Edge',
        directory: path.join(config, 'microsoft-edge/NativeMessagingHosts'),
        create: false,
      },
      {
        label: 'Brave',
        directory: path.join(config, 'BraveSoftware/Brave-Browser/NativeMessagingHosts'),
        create: false,
      },
    ];
  }
  if (process.platform === 'darwin') {
    const support = path.join(os.homedir(), 'Library/Application Support');
    return [
      {
        label: 'Chrome',
        directory: path.join(support, 'Google/Chrome/NativeMessagingHosts'),
        create: true,
      },
      {
        label: 'Chromium',
        directory: path.join(support, 'Chromium/NativeMessagingHosts'),
        create: false,
      },
      {
        label: 'Edge',
        directory: path.join(support, 'Microsoft Edge/NativeMessagingHosts'),
        create: false,
      },
      {
        label: 'Brave',
        directory: path.join(support, 'BraveSoftware/Brave-Browser/NativeMessagingHosts'),
        create: false,
      },
    ];
  }
  return [];
}

/**
 * Point one browser's registration at the freshly built binary.
 *
 * Returns whether the file changed. A registration that belongs to another host
 * is never overwritten; the caller decides whether that is fatal.
 */
async function updateHostRegistration(
  registrationPath: string,
  create: boolean,
  id: string,
): Promise<boolean> {
  let registration: Record<string, unknown>;
  let mode = 0o600;
  try {
    const [source, file] = await Promise.all([
      readFile(registrationPath, 'utf8'),
      stat(registrationPath),
    ]);
    const parsed: unknown = JSON.parse(source);
    if (!isRecord(parsed)) throw new Error('invalid host registration');
    registration = parsed;
    mode = file.mode;
  } catch (error: unknown) {
    if (!isRecord(error) || error.code !== 'ENOENT' || !create) {
      if (!isRecord(error) || error.code !== 'ENOENT')
        throw new Error('Native Messaging Host registration is invalid; left it unchanged.');
      return false;
    }
    registration = {
      name: nativeHostName,
      description: 'CoSpace browser review bridge',
      type: 'stdio',
      allowed_origins: [],
    };
    await mkdir(path.dirname(registrationPath), { recursive: true, mode: 0o700 });
    await open(registrationPath, 'wx', mode).then((file) =>
      file.writeFile(`${JSON.stringify(registration, null, 2)}\n`).then(() => file.close()),
    );
  }
  if (
    registration.name !== nativeHostName ||
    registration.type !== 'stdio' ||
    (registration.path !== undefined &&
      registration.path !== debugBinary &&
      registration.path !== legacyHostPath &&
      registration.path !== installedCompanionPath())
  )
    throw new Error('Native Messaging registration belongs to another host; skipped replacement.');
  const origins = registration.allowed_origins;
  if (!Array.isArray(origins) || !origins.every((origin: unknown) => typeof origin === 'string'))
    throw new Error('Native Messaging allowed_origins is invalid; left it unchanged.');
  const next = {
    ...registration,
    path: debugBinary,
    allowed_origins: [...new Set([...origins, `chrome-extension://${id}/`])],
  };
  if (registration.path !== debugBinary) {
    await replaceJson(registrationPath, next, mode);
    return true;
  }
  if (JSON.stringify(registration.allowed_origins) !== JSON.stringify(next.allowed_origins)) {
    await replaceJson(registrationPath, next, mode);
    return true;
  }
  return false;
}

async function updateChromiumHosts(): Promise<void> {
  const directories = chromiumHostDirectories();
  if (directories.length === 0) {
    console.warn(
      '[dev:browser-extension] automatic Rust Host refresh is supported on Chrome for Linux/macOS only.',
    );
    return;
  }
  const id = extensionId(JSON.parse(await readFile(extensionManifest, 'utf8')) as unknown);
  const updated: string[] = [];
  for (const { label, directory, create } of directories) {
    const registrationPath = path.join(directory, `${nativeHostName}.json`);
    try {
      if (await updateHostRegistration(registrationPath, create, id)) updated.push(label);
    } catch (error: unknown) {
      // A browser the developer does not use must not fail the build, but a
      // broken Chrome registration still does: it is the one we always manage.
      if (label === 'Chrome') throw error;
      console.warn(
        `[dev:browser-extension] ${label} Native Messaging Host left unchanged: ${
          error instanceof Error ? error.message : 'unexpected failure'
        }`,
      );
    }
  }
  if (updated.length > 0)
    console.log(
      `[dev:browser-extension] Native Messaging Host now points to the Rust debug build for ${updated.join(', ')} (extension ${id}).`,
    );
}

await updateWorkbuddyConfig();
await updateChromiumHosts();
