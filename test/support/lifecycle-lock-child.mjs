import { startLocalService } from '../../packages/local-runtime/src/service.js';
const [dataHome, runtimeHome, versionHome, hold] = process.argv.slice(2);
try {
  const service = await startLocalService({ dataHome, runtimeHome, versionHome, daemonIdleTimeoutMs: 0, beforeAdvertise: async () => {
    process.send?.({ state: 'opening' });
    if (hold === 'hold') await new Promise(() => {});
    await new Promise(resolve => process.once('message', resolve));
  } });
  process.send?.({ state: 'ready', pid: process.pid });
  process.on('message', async message => { if (message === 'close') { await service.close(); process.exit(0); } });
} catch (error) { process.send?.({ state: 'error', code: error.code }); process.exitCode = 1; }
