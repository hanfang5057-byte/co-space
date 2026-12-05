import { ensureLocalDaemon } from '../../packages/local-runtime/src/manager.js';
const [dataHome, runtimeHome, sourceVersionHome] = process.argv.slice(2);
try { await ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome, version: '0.2.6-fault', timeoutMs: 10000 }); }
catch { process.exitCode = 1; }
