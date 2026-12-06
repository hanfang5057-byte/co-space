import { spawnSync } from 'node:child_process';
import { access, chmod, copyFile, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NATIVE_HOST_NAME } from '../apps/agent-co-space/native-host-config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configPath = path.join(os.homedir(), '.workbuddy', 'mcp.json');
const serverName = 'cospace-browser-test';
const debugEntry = path.join(root, 'apps/agent-co-space/bin/cospace-agent-space.js');
const debugRuntime = path.join(root, 'apps/agent-co-space/dist/mcp-entry.mjs');
const debugHost = path.join(root, 'apps/agent-co-space/dist/native-host/host.mjs');
const hostHome = path.join(os.homedir(), '.cospace-browser-bridge/native-host');
const minimumVersion = [22, 22, 2];

function nodeVersion(executable) {
  const result = spawnSync(executable, ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (result.error || result.status !== 0) return null;
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(result.stdout.trim());
  return match ? match.slice(1).map(Number) : null;
}

function supportsRuntime(version) {
  return version && (version[0] > minimumVersion[0]
    || version[0] === minimumVersion[0] && (version[1] > minimumVersion[1]
      || version[1] === minimumVersion[1] && version[2] >= minimumVersion[2]));
}

async function chooseNode(existingCommand) {
  const runtimeRoot = path.join(os.homedir(), '.workbuddy/binaries/node');
  const candidates = [path.join(runtimeRoot, 'current/bin/node')];
  try {
    const versions = (await readdir(path.join(runtimeRoot, 'versions')))
      .filter(name => /^\d+\.\d+\.\d+$/.test(name))
      .sort((a, b) => {
        const left = a.split('.').map(Number), right = b.split('.').map(Number);
        for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return right[i] - left[i];
        return 0;
      });
    candidates.push(...versions.map(version => path.join(runtimeRoot, 'versions', version, 'bin/node')));
  } catch {}
  if (existingCommand) candidates.push(existingCommand);
  candidates.push(process.execPath);
  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (!path.isAbsolute(candidate)) continue;
    try { await access(candidate); } catch { continue; }
    if (supportsRuntime(nodeVersion(candidate))) return candidate;
  }
  throw new Error('No Node.js >=22.22.2 runtime is available for Workbuddy MCP.');
}

async function updateConfig() {
  await access(debugEntry);
  await access(debugRuntime);
  await access(debugHost);
  let source;
  let currentStat;
  try {
    [source, currentStat] = await Promise.all([readFile(configPath, 'utf8'), stat(configPath)]);
  } catch (error) {
    if (error.code === 'ENOENT') {
      console.warn('[dev:browser-extension] Workbuddy mcp.json was not found; skipping local MCP registration.');
      return null;
    }
    throw error;
  }

  let config;
  try { config = JSON.parse(source); }
  catch { throw new Error('Workbuddy mcp.json is not valid JSON; left it unchanged.'); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Workbuddy mcp.json must contain a JSON object.');
  const servers = config.mcpServers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) throw new Error('Workbuddy mcp.json has no mcpServers object; left it unchanged.');

  const previous = servers[serverName];
  const command = await chooseNode(previous?.command);
  const args = [debugEntry, 'mcp'];
  const runtime = { ...(previous?.runtime || {}), type: 'node', version: '>=22.22.2' };
  if (previous?.command === command && JSON.stringify(previous?.args) === JSON.stringify(args)
      && previous?.runtime?.type === runtime.type && previous?.runtime?.version === runtime.version) {
    console.log(`[dev:browser-extension] Workbuddy MCP “${serverName}” already points to the local debug build.`);
    return command;
  }

  const next = {
    ...config,
    mcpServers: {
      ...servers,
      [serverName]: { ...(previous && typeof previous === 'object' ? previous : {}), command, args, runtime },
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
  } catch (error) {
    await file.close().catch(() => {});
    await rm(tempPath, { force: true });
    throw error;
  }
  console.log(`[dev:browser-extension] Workbuddy MCP “${serverName}” now points to the local debug build; restart that MCP server to load it.`);
  return command;
}

function nativeHostRegistrationPath() {
  if (process.platform === 'linux') return path.join(os.homedir(), '.config/google-chrome/NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`);
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`);
  return null;
}

async function refreshNativeHost(command) {
  const registrationPath = nativeHostRegistrationPath();
  if (!registrationPath) {
    console.warn('[dev:browser-extension] automatic Native Messaging Host refresh is supported on Chrome for Linux/macOS only.');
    return;
  }
  let manifest;
  try { manifest = JSON.parse(await readFile(registrationPath, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') {
      console.warn('[dev:browser-extension] Chrome Native Messaging Host is not registered; run install-host once from the extension settings page.');
      return;
    }
    throw new Error('Chrome Native Messaging Host registration is invalid; left it unchanged.');
  }
  const expectedPath = path.join(hostHome, 'host');
  if (manifest.name !== NATIVE_HOST_NAME || manifest.path !== expectedPath) {
    console.warn('[dev:browser-extension] Chrome Native Messaging registration is not the managed CoSpace host; skipped Host replacement.');
    return;
  }
  const extensionId = (manifest.allowed_origins || []).map(origin => /^chrome-extension:\/\/([a-p]{32})\/$/.exec(origin)?.[1]).find(Boolean);
  if (!extensionId) throw new Error('Chrome Native Messaging registration has no valid CoSpace extension ID.');
  const result = spawnSync(command, [debugEntry, 'install-host', extensionId], { cwd: root, stdio: 'inherit', timeout: 15000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`local Native Messaging Host install exited with ${result.status ?? result.signal}`);
  console.log('[dev:browser-extension] Chrome Native Messaging Host refreshed from the local debug build; reload CoSpace to reconnect.');
}

async function configureLocalDebug() {
  const command = await updateConfig() || await chooseNode(null);
  await refreshNativeHost(command);
}

configureLocalDebug().catch(error => {
  console.error(`[dev:browser-extension] Workbuddy MCP setup failed: ${error.message}`);
  process.exitCode = 1;
});
