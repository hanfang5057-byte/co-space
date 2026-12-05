import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile, lstat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureLocalDaemon, installRuntimeVersion, localServiceStatus, stopLocalDaemon } from '../packages/local-runtime/src/manager.js';
import { startStdioMcp } from '../packages/local-runtime/src/mcp-client.js';
import { resolveDataHome, resolveDevelopmentDataHome, resolveRuntimeHome } from '../packages/local-runtime/src/paths.js';

const root = path.resolve(import.meta.dirname, '..');
const dataHome = resolveDevelopmentDataHome();
const runtimeHome = resolveRuntimeHome({ dataHome });
const runtimeVersion = JSON.parse(await readFile(path.join(root, 'apps/local-server/package.json'), 'utf8')).version;
const watched = ['packages', 'apps/local-server/src', 'apps/local-server/scripts', 'assets'];
const ignored = new Set(['node_modules', 'dist', '.git']);
const workBuddyConfigPath = path.join(os.homedir(), '.workbuddy', 'mcp.json');

async function installWorkBuddyMcp() {
  const configDir = path.dirname(workBuddyConfigPath);
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  for (const target of [configDir, workBuddyConfigPath]) {
    try { if ((await lstat(target)).isSymbolicLink()) throw new Error('Refusing to modify a symbolic link in WorkBuddy MCP configuration.'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  let before = null;
  try { before = await readFile(workBuddyConfigPath); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  let config = {};
  if (before) {
    try { config = JSON.parse(before.toString()); }
    catch { throw new Error('WorkBuddy MCP configuration is invalid JSON; nothing was changed.'); }
  }
  if (!config || typeof config !== 'object' || Array.isArray(config) || (config.mcpServers !== undefined && (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers)))) {
    throw new Error('WorkBuddy MCP configuration has an unsupported structure; nothing was changed.');
  }
  const server = {
    command: 'node',
    args: [path.join(root, 'scripts', 'dev-local.mjs'), 'mcp'],
    runtime: { type: 'node', version: '>=22.22.2' },
    ...(process.env.COSPACE_DEV_HOME ? { env: { COSPACE_DEV_HOME: process.env.COSPACE_DEV_HOME } } : {}),
  };
  const hasExisting = Object.hasOwn(config.mcpServers ?? {}, 'cospace-local-dev');
  const existing = config.mcpServers?.['cospace-local-dev'];
  if (hasExisting) {
    if (!isDeepStrictEqual(existing, server)) throw new Error('WorkBuddy already has a different cospace-local-dev entry; review it before changing the configuration.');
    console.log('[dev:local] WorkBuddy MCP entry already configured; left unchanged.');
    return;
  }
  config.mcpServers ||= {};
  config.mcpServers['cospace-local-dev'] = server;
  const content = `${JSON.stringify(config, null, 2)}\n`;
  const originalMode = before ? (await stat(workBuddyConfigPath)).mode & 0o777 : 0o600;
  const temporary = path.join(configDir, `.${path.basename(workBuddyConfigPath)}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    await writeFile(temporary, content, { mode: originalMode, flag: 'wx' });
    let current = null;
    try { current = await readFile(workBuddyConfigPath); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if ((before === null) !== (current === null) || (before && !before.equals(current))) throw new Error('WorkBuddy MCP configuration changed during setup; retry.');
    if (before) {
      const backup = `${workBuddyConfigPath}.cospace-backup-${Date.now()}-${randomBytes(4).toString('hex')}`;
      await writeFile(backup, before, { mode: originalMode, flag: 'wx' });
      console.log('[dev:local] Backed up the previous WorkBuddy MCP configuration.');
    }
    await rename(temporary, workBuddyConfigPath);
    console.log('[dev:local] Added WorkBuddy MCP entry "cospace-local-dev". Restart WorkBuddy to connect.');
  } finally { await rm(temporary, { force: true }); }
}
export function shouldRebuild(name) {
  const normalized = name.replaceAll('\\', '/');
  return !normalized.split('/').some(part => ignored.has(part)) && /\.(js|jsx|mjs|css|html|json|svg|png|webp)$/i.test(normalized);
}

function assertIsolatedDataHome() {
  const devProfile = resolveRuntimeHome({ dataHome });
  const configuredLocalHome = process.env.COSPACE_WEB_HOME && path.resolve(process.env.COSPACE_WEB_HOME) !== dataHome ? [process.env.COSPACE_WEB_HOME] : [];
  const productionHomes = [resolveDataHome({}), ...configuredLocalHome, path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'space'), ...(process.env.DSH_SPACE_HOME ? [process.env.DSH_SPACE_HOME] : [])];
  if (productionHomes.some(home => resolveRuntimeHome({ dataHome: home }) === devProfile)) {
    throw new Error('The shared development profile must differ from production Local Server and DSH data directories.');
  }
}

async function mcp() {
  assertIsolatedDataHome();
  const status = await localServiceStatus({ dataHome, runtimeHome });
  if (!status.running) throw new Error('Dev server is not running. Start npm run dev:local first.');
  if (!status.compatible || status.implementation !== 'node') throw new Error('The dev service protocol is incompatible. Stop it and restart npm run dev:local.');
  const secrets = JSON.parse(await readFile(path.join(runtimeHome, 'secrets.json'), 'utf8'));
  await startStdioMcp({ ...status, rpcToken: secrets.rpcToken, uiToken: secrets.uiToken });
}

async function main() {
  assertIsolatedDataHome();
  if (process.argv.includes('--workbuddy')) await installWorkBuddyMcp();
  await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
  let lock;
  const lockPath = path.join(runtimeHome, 'dev.lock');
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const pid = Number((await readFile(lockPath, 'utf8')).trim());
    if (!Number.isInteger(pid) || pid <= 0) throw new Error(`Invalid dev lock: ${lockPath}`);
    try { process.kill(pid, 0); throw new Error(`Dev server is already running (PID ${pid}).`); }
    catch (check) { if (check.code !== 'ESRCH') throw check; }
    await rm(lockPath);
    lock = await open(lockPath, 'wx', 0o600);
  }
  await lock.writeFile(`${process.pid}\n`);
  await lock.close();
  const dirs = [];
  const watchers = [];
  let running = false, stopping = false, queued = false, timer, retry, port;
  const stop = () => { void shutdown(); };
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer); clearTimeout(retry);
    watchers.forEach(watcher => watcher.close());
    while (running) await new Promise(resolve => setTimeout(resolve, 100));
    try { await stopLocalDaemon({ dataHome, runtimeHome, allowActiveUiSessions: true }); }
    catch (error) { console.error(`[dev:local] Service kept running: ${error.message}`); }
    await rm(lockPath, { force: true });
    await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true })));
    console.log('[dev:local] stopped; data preserved');
  }
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  async function build() {
    const output = await mkdtemp(path.join(os.tmpdir(), 'cospace-build-'));
    dirs.push(output);
    const child = spawn(process.execPath, [path.join(root, 'apps/local-server/scripts/build.mjs')], {
      cwd: root, env: { ...process.env, COSPACE_BUILD_OUTPUT: output, COSPACE_DEBUG_BUILD: '1' }, stdio: 'inherit',
    });
    await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(new Error(`build exited with ${code}`))); });
    return output;
  }
  async function pump() {
    if (running || stopping) return;
    running = true;
    while (queued && !stopping) {
      queued = false;
      let output;
      try {
        output = await build();
        if (stopping) break;
        // The debug build shares the released version with a `-dev` suffix, the
        // same label the review UI shows. The content-addressed install
        // directory still separates rebuilds, so a stable label cannot mask a
        // stale build.
        const version = `${runtimeVersion}-dev`;
        const existing = await localServiceStatus({ dataHome, runtimeHome });
        if (existing.running) {
          port = existing.port;
          try { await stopLocalDaemon({ dataHome, runtimeHome, allowActiveUiSessions: true }); }
          catch (error) {
            console.error(`[dev:local] Restart deferred: ${error.message}. Retrying after Agent disconnects.`);
            retry = setTimeout(() => { queued = true; void pump(); }, 3000);
            continue;
          }
        }
        const { versionHome } = await installRuntimeVersion({ sourceVersionHome: output, runtimeHome, version });
        // The watcher owns replacement of its own daemon: a reused debug profile
        // must never make the DSH debug build and this watcher restart each other.
        const endpoint = await ensureLocalDaemon({ dataHome, runtimeHome, versionHome, version, devPort: port, allowVersionSkew: true });
        port = endpoint.port;
        const url = `http://${endpoint.host}:${endpoint.port}/`;
        console.log(`[dev:local] ${url} | ${version} | data: ${dataHome}`);
        if (!main.opened && process.env.COSPACE_DEV_NO_OPEN !== '1') {
          main.opened = true;
          const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open';
          const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
          const opener = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
          opener.on('error', error => console.error(`[dev:local] Could not open browser: ${error.message}`)); opener.unref();
        }
        console.log('[dev:local] Refresh the page after rebuild. Ctrl-C stops the server.');
      } catch (error) { console.error(`[dev:local] ${error.message}; watching for changes`); }
      finally { if (output) { await rm(output, { recursive: true, force: true }); dirs.splice(dirs.indexOf(output), 1); } }
    }
    running = false;
  }
  for (const dir of watched) {
    const watcher = watch(path.join(root, dir), { recursive: true }, (_event, filename) => {
      if (!filename || !shouldRebuild(filename.toString())) return;
      clearTimeout(timer); clearTimeout(retry);
      timer = setTimeout(() => { queued = true; void pump(); }, 150);
    });
    watcher.on('error', error => console.error(`[dev:local] watcher error: ${error.message}`));
    watchers.push(watcher);
  }
  console.log(`[dev:local] watching ${watched.join(', ')}`);
  console.log(`[dev:local] daemon log: ${path.join(runtimeHome, 'daemon.log')}`);
  queued = true;
  await pump();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--workbuddy') && process.argv[2] !== undefined && process.argv[2] !== '--workbuddy') {
    console.error('[dev:local] --workbuddy can only be used when starting the watcher.');
    process.exitCode = 1;
  } else {
    (process.argv[2] === 'mcp' ? mcp() : process.argv[2] === 'clean' ? clean() : main()).catch(error => { console.error(`[dev:local] ${error.message}`); process.exitCode = 1; });
  }
}

async function clean() {
  assertIsolatedDataHome();
  await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
  try { await open(path.join(runtimeHome, 'dev.lock'), 'wx').then(async file => { await file.close(); }); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('Stop the development watcher before cleaning.'); throw error; }
  try {
    if ((await localServiceStatus({ dataHome, runtimeHome })).running) throw new Error('Stop the development service before cleaning.');
    await rm(path.join(runtimeHome, 'versions'), { recursive: true, force: true });
    console.log('[dev:local] Removed development runtime builds; documents preserved.');
  } finally { await rm(path.join(runtimeHome, 'dev.lock'), { force: true }); }
}
