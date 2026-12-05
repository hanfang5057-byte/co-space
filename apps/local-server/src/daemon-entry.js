import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createDiagnostics, safeErrorCode } from '../../../packages/diagnostics/src/index.js';
import { createFileSink } from '../../../packages/local-runtime/src/diagnostics.js';
import { startLocalService } from '../../../packages/local-runtime/src/service.js';
import { LOCAL_PROTOCOL_VERSION, LOCAL_DATA_LAYOUT_VERSION, envAbsolutePath, resolveDataHome, resolveRuntimeHome } from '../../../packages/local-runtime/src/paths.js';

let sink;
let log;
async function run() {
  // The manager always passes absolute paths; validating them here keeps a
  // stray relative or empty value from silently selecting another profile.
  const dataHome = path.resolve(envAbsolutePath('COSPACE_DATA_HOME', process.env.COSPACE_DATA_HOME) ?? resolveDataHome());
  const runtimeHome = path.resolve(envAbsolutePath('COSPACE_RUNTIME_HOME', process.env.COSPACE_RUNTIME_HOME) ?? resolveRuntimeHome({ dataHome }));
  const versionHome = path.resolve(envAbsolutePath('COSPACE_VERSION_HOME', process.env.COSPACE_VERSION_HOME) ?? path.dirname(process.argv[1]));
  const version = process.env.COSPACE_PACKAGE_VERSION || '0.0.0';
  const runtimeId = randomUUID();
  let debugDeadline = 0;
  const updateDebug = async () => {
    try {
      const config = JSON.parse(await readFile(path.join(runtimeHome, 'debug.json'), 'utf8'));
      debugDeadline = Number.isSafeInteger(config.issuedAt) && Number.isSafeInteger(config.expiresAt) && config.expiresAt > config.issuedAt && config.expiresAt - config.issuedAt <= 30 * 60000 && config.issuedAt <= Date.now() ? config.expiresAt : 0;
    } catch { debugDeadline = 0; }
  };
  await updateDebug();
  const debugTimer = setInterval(() => void updateDebug(), 5000); debugTimer.unref();
  const debugUntil = () => debugDeadline;
  const requestedPort = process.env.COSPACE_DEV_PORT === undefined ? undefined : Number(process.env.COSPACE_DEV_PORT);
  if (requestedPort !== undefined && (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535)) throw new Error('Invalid development port');
  const service = await startLocalService({ dataHome, runtimeHome, versionHome, version, port: requestedPort, fallbackPort: requestedPort !== undefined && requestedPort !== 0, allowMigration: process.env.COSPACE_DAEMON_ALLOW_MIGRATION !== '0', diagnostics: { sink: record => sink?.write(record), status: () => sink?.status() ?? 'pending', runtimeId, debugUntil }, onOwnershipAcquired: () => { sink = createFileSink(runtimeHome); log = createDiagnostics({ sink: record => sink.write(record), host: 'local', component: 'daemon', runtimeId, appVersion: version, debugUntil }); log('service.start', { protocolVersion: LOCAL_PROTOCOL_VERSION, dataLayoutVersion: LOCAL_DATA_LAYOUT_VERSION }); return async () => { log('service.stop'); await sink.close(); }; } });
  log('service.ready', { protocolVersion: LOCAL_PROTOCOL_VERSION, dataLayoutVersion: LOCAL_DATA_LAYOUT_VERSION, outcome: 'success' });
  let stopping;
  const shutdown = () => stopping ??= service.close().finally(() => { process.exit(0); });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
run().catch(async error => { log?.('service.failure', { level: 'error', errorCode: safeErrorCode(error) }); await sink?.close(); process.stderr.write('CoSpace Local Server failed to start. Check diagnostics.\n'); process.exitCode = 1; });
