import { readFile, stat, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createDiagnostics, safeErrorCode } from '../../../packages/diagnostics/src/index.js';
import { readDataLayout, DATA_LAYOUT_VERSION } from '../../../packages/review-core/src/data-layout.js';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureLocalDaemon, localServiceStatus, migrateLocalService, probeLocalService, stopLocalDaemon } from '../../../packages/local-runtime/src/manager.js';
import { exportDiagnostics } from '../../../packages/local-runtime/src/diagnostics.js';
import { resolveDataHome, resolveRuntimeHome } from '../../../packages/local-runtime/src/paths.js';

const distRoot = path.dirname(fileURLToPath(import.meta.url));
const metadata = JSON.parse(await readFile(path.join(distRoot, 'package.json'), 'utf8'));
const managerLog = createDiagnostics({ host: 'local', component: 'manager', runtimeId: randomUUID(), appVersion: metadata.version, sink: record => process.stderr.write(`${JSON.stringify(record)}\n`) });
async function ensureService({ allowDowngrade = false } = {}) {
  const dataHome = resolveDataHome();
  const runtimeHome = resolveRuntimeHome({ dataHome });
  return ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome: distRoot, version: metadata.version, allowDowngrade, diagnostics: managerLog });
}
function serviceAdvice(status) {
  const lines = [];
  if (status.migrationRequired) lines.push('run `cospace-local service upgrade` to migrate the data layout (a backup is taken first).');
  if (status.protocolBlocked) lines.push('the service protocol is incompatible; close other CoSpace sessions and update or restart with a compatible package.');
  else if (status.dataLayoutBlocked) lines.push('the service uses a newer data layout; update this package to a build that supports the data before using it.');
  else if (status.pluginBehind) lines.push(`the service is newer than this package; upgrade the package to ${status.version}.`);
  else if (status.relation === 'incompatible-protocol' || status.relation === 'incompatible-data') lines.push('close review pages and Agent connections, then run `cospace-local service restart`.');
  else if (status.relation === 'host-ahead') lines.push('close review pages and Agent connections, then run `cospace-local service restart` to replace the older service.');
  else if (status.relation === 'build-drift') lines.push('the service has the same version but a different build; stop and start it to run this package\'s build.');
  if (lines.length === 0) lines.push('the service and this package agree.');
  return lines;
}
function mcpCompatibilityBlock(error) {
  const messages = {
    LOCAL_SERVER_PROTOCOL_MISMATCH: 'CoSpace is blocked because the running Local Server protocol is incompatible. Update or restart CoSpace with a compatible package, then reconnect the Agent.',
    DATA_LAYOUT_MISMATCH: 'CoSpace is blocked because the data layout is newer than this package supports. Update the Local Server package before reconnecting; do not delete or move the data directory.',
    DATA_LAYOUT_MIGRATION_REQUIRED: 'CoSpace is blocked until its data layout is upgraded. Close other CoSpace sessions and run `cospace-local service upgrade`, then reconnect the Agent.',
  };
  if (!messages[error?.code]) return null;
  return Object.assign(new Error(messages[error.code]), { code: error.code });
}

function openBrowser(url) {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : ['xdg-open', [url]];
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
  child.once('error', () => process.stderr.write('Could not open browser.\n'));
  child.unref();
}
async function installAgent(agent) {
  // Agent-specific setup stays at the product edge. MCP and Skill contracts
  // remain shared so additional client installers do not branch the runtime.
  const installers = { workbuddy: 'install.cjs' };
  const entry = installers[agent];
  if (!entry) throw new Error(`Unsupported Agent installer: ${agent || '(missing)'}. Available: ${Object.keys(installers).join(', ')}`);
  const installer = spawn(process.execPath, [path.join(distRoot, entry), '--agent', agent], { stdio: 'inherit' });
  const code = await new Promise((resolve, reject) => {
    installer.once('error', reject);
    installer.once('exit', (status, signal) => resolve(status ?? (signal ? 1 : 0)));
  });
  if (code !== 0) process.exitCode = code;
}
try {
  const [mode = 'mcp', action] = process.argv.slice(2);
  if (mode === 'diagnostics' && action === 'debug') {
    const minutes = process.argv[4];
    const runtimeHome = resolveRuntimeHome({ dataHome: resolveDataHome() });
    const configPath = path.join(runtimeHome, 'debug.json');
    if (process.argv.length !== 5 || !/^(?:off|[1-9]|[12][0-9]|30)$/.test(minutes || '')) throw Object.assign(new Error('Invalid debug duration'), { code: 'INVALID_INPUT' });
    if (minutes === 'off') { await rm(configPath, { force: true }); process.stdout.write('Debug logging disabled.\n'); }
    else {
      await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
      const issuedAt = Date.now(); const expiresAt = issuedAt + Number(minutes) * 60000;
      const temporary = `${configPath}.${randomUUID()}.tmp`;
      try { await writeFile(temporary, JSON.stringify({ issuedAt, expiresAt }), { mode: 0o600, flag: 'wx' }); await rename(temporary, configPath); } finally { await rm(temporary, { force: true }); }
      process.stdout.write(`Debug logging enabled until ${new Date(expiresAt).toISOString()}; it expires automatically.\n`);
    }
  } else if (mode === 'diagnostics' && (!action || action === 'export')) {
    const dataHome = resolveDataHome();
    const runtimeHome = resolveRuntimeHome({ dataHome });
    const status = await localServiceStatus({ dataHome, runtimeHome }).catch(() => null);
    const exists = file => stat(file).then(() => true, error => error.code === 'ENOENT' ? false : null);
    const endpointPresent = await exists(path.join(runtimeHome, 'endpoint.json'));
    const databasePresent = await exists(path.join(dataHome, 'review.sqlite'));
    const logPresent = await exists(path.join(runtimeHome, 'logs', 'daemon.jsonl'));
    let layout = null;
    if (databasePresent) { try { layout = readDataLayout(dataHome); } catch {} }
    const summary = { version: metadata.version, platform: process.platform, architecture: process.arch, nodeVersion: process.versions.node, service: status?.running ? 'running' : endpointPresent === false && status ? 'not_advertised' : 'unknown', protocolCompatible: status?.running ? status.compatible : null, profileId: status?.runtimeId ?? path.basename(runtimeHome), mode: status?.mode ?? null, buildId: status?.buildId ?? null, dataHomeIsDefault: path.resolve(dataHome) === path.resolve(resolveDataHome({})), dataLayoutVersion: layout, dataLayoutVersionNotNewer: layout === null ? null : layout <= DATA_LAYOUT_VERSION, logFilePresent: logPresent, logStatus: status?.running ? status.logStatus : 'unknown' };

    if (action === 'export') {
      const destination = process.argv[4];
      if (!destination || process.argv.length !== 5) throw new Error('Usage: diagnostics export <destination.json.gz>');
      const result = await exportDiagnostics({ runtimeHome, destination, summary });
      process.stdout.write(`Diagnostics saved: ${destination} (${result.records} records). Review before sharing.\n`);
    } else process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else if (mode === 'install' && action === '--agent' && process.argv.length === 5) {
    await installAgent(process.argv[4]);
  } else if (mode === 'mcp') {
    let endpoint;
    let blockedError;
    try { endpoint = await ensureService(); }
    catch (error) {
      blockedError = mcpCompatibilityBlock(error);
      if (!blockedError) throw error;
    }
    const { startStdioMcp } = await import(pathToFileURL(path.join(distRoot, 'mcp.cjs')).href);
    await startStdioMcp(endpoint ? { ...endpoint, url: `http://${endpoint.host}:${endpoint.port}/` } : null, { packageVersion: metadata.version, blockedError, recoverEndpoint: ensureService });
  } else if (mode === 'service' && action === 'status') {
    const dataHome = resolveDataHome();
    const runtimeHome = resolveRuntimeHome({ dataHome });
    // Human-facing output only: the data home disambiguates two profiles at a
    // glance, and this line never reaches the diagnostic log.
    const status = await probeLocalService({ dataHome, runtimeHome, version: metadata.version, sourceVersionHome: distRoot }).catch(() => null);
    if (!status?.running) {
      process.stdout.write(`CoSpace Local Server is not running.\n  data ${dataHome}\n`);
    } else {
      const lines = [
        `CoSpace ${status.version} ${status.url}`,
        `  profile ${status.runtimeId ?? 'unknown'}${status.mode === 'dev' ? ' (dev)' : ''}`,
        `  data ${dataHome}`,
        `  package ${metadata.version}`,
        `  relation ${status.relation}${status.migrationRequired ? ' (data layout upgrade required)' : ''}`,
        ...serviceAdvice(status).map(line => `  ${line}`),
      ];
      process.stdout.write(`${lines.join('\n')}\n`);
    }
  } else if (mode === 'service' && action === 'stop') {
    await stopLocalDaemon(); process.stdout.write('CoSpace Local Server stopped. Data was preserved.\n');
  } else if (mode === 'service' && action === 'upgrade') {
    const status = await localServiceStatus().catch(() => null);
    if (status?.running) await stopLocalDaemon({ allowIncompatible: true });
    const result = await migrateLocalService();
    process.stdout.write(`CoSpace data layout: ${result.dataLayoutVersion}.${result.backupPath ? ` Backup: ${result.backupPath}.` : ''}\n`);
  } else if (mode === 'service' && ['start', 'open', 'restart'].includes(action)) {
    if (action === 'restart') await stopLocalDaemon();
    const endpoint = await ensureService({ allowDowngrade: process.argv.includes('--allow-downgrade') }); const url = `http://${endpoint.host}:${endpoint.port}/`;
    if (action === 'open') openBrowser(url);
    process.stdout.write(`CoSpace Local Server: ${url}\n`);
  } else throw new Error(`Unknown command: ${[mode, action].filter(Boolean).join(' ')}`);
} catch (error) {
  const code = safeErrorCode(error);
  const help = { ALREADY_EXISTS: 'The output already exists; choose another destination.', PERMISSION_DENIED: 'Access denied; check destination permissions.', STORAGE_FULL: 'Storage is full; free space and retry.', ACTIVE_MCP_CLIENTS: 'Close active review pages and Agent connections before stopping the service.', LOCAL_SERVER_START_TIMEOUT: 'The service did not become ready; inspect the diagnostics report.', INVALID_INPUT: 'Invalid command, argument or configured path; COSPACE_WEB_HOME and COSPACE_DEV_HOME must be absolute paths without shell expansion.', RUNTIME_ASSETS_INVALID: 'The CoSpace runtime files are incomplete; reinstall the package.', RUNTIME_INTEGRITY_FAILED: 'The CoSpace runtime copy was damaged; retry, then reinstall.', RUNTIME_INSTALL_CONFLICT: 'Another process kept replacing the runtime; retry in a moment.', LOCAL_SERVER_VERSION_MISMATCH: 'Close active review pages and Agent connections before switching versions.', LOCAL_SERVER_BUILD_MISMATCH: 'Close active review pages and Agent connections before switching builds.' };
  managerLog('service.failure', { level: 'error', outcome: 'failure', errorCode: code });
  process.stderr.write(`CoSpace Local Server: ${code}. ${help[code] || 'Run cospace-local diagnostics for details.'}\n`);
  process.exitCode = 1;
}
