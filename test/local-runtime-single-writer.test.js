import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

const helper = path.resolve('test/support/lifecycle-lock-child.mjs');
const versionHome = path.resolve('apps/local-server/dist');
const spawn = (root, runtime, hold = '') => fork(helper, [path.join(root, 'data'), path.join(root, runtime), versionHome, hold], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
const message = child => Promise.race([once(child, 'message').then(([value]) => value), once(child, 'exit').then(([code]) => { throw new Error(`child exited before message: ${code}`); }), new Promise((_, reject) => { setTimeout(() => reject(new Error('child timed out')), 8000).unref(); })]);
const exit = child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, 'exit');

test('a second process cannot open the same data while the first is starting; crash releases ownership', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-owner-'));
  const children = [];
  try {
    const first = spawn(root, 'runtime-a', 'hold'); children.push(first);
    assert.equal((await message(first)).state, 'opening');
    const second = spawn(root, 'runtime-b'); children.push(second);
    const result = await message(second);
    assert.deepEqual(result, { state: 'error', code: 'SERVICE_ALREADY_RUNNING' });
    await exit(second);
    first.kill('SIGKILL'); await exit(first);
    const third = spawn(root, 'runtime-c'); children.push(third);
    assert.equal((await message(third)).state, 'opening');
    third.send('continue');
    assert.equal((await message(third)).state, 'ready');
    third.send('close'); await exit(third);
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exit(child); }
    await rm(root, { recursive: true, force: true });
  }
});

test('a timed-out launcher cannot cause two delayed daemons to own the profile', { timeout: 30000 }, async () => {
  const { cp, readFile, writeFile } = await import('node:fs/promises');
  const { ensureLocalDaemon, stopLocalDaemon } = await import('../packages/local-runtime/src/manager.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-slow-start-'));
  const source = path.join(root, 'source');
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const marker = path.join(root, 'candidates');
  await cp(versionHome, source, { recursive: true });
  await cp(path.join(source, 'daemon.cjs'), path.join(source, 'real.cjs'));
  // The runtime installer copies only known assets, so embed the original bundle.
  const original = await readFile(path.join(source, 'daemon.cjs'), 'utf8');
  const wrapped = `require('node:fs').appendFileSync(${JSON.stringify(marker)}, process.pid + '\\n'); setTimeout(() => { ${original}\n }, 1200);`;
  await writeFile(path.join(source, 'daemon.cjs'), wrapped);
  try {
    await assert.rejects(ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome: source, version: '0.2.6-fault', timeoutMs: 300 }), { code: 'LOCAL_SERVER_START_TIMEOUT' });
    const ready = await ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome: source, version: '0.2.6-fault', timeoutMs: 10000 });
    const candidates = (await readFile(marker, 'utf8')).trim().split('\n').map(Number);
    assert.ok(candidates.includes(ready.pid));
    await new Promise(resolve => setTimeout(resolve, 1700));
    for (const pid of candidates.filter(pid => pid !== ready.pid)) {
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    }
  } finally {
    await stopLocalDaemon({ dataHome, runtimeHome, allowActiveUiSessions: true }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('launcher death before endpoint publication does not admit a second database owner', { timeout: 30000 }, async () => {
  const { cp, readFile, writeFile } = await import('node:fs/promises');
  const { ensureLocalDaemon, stopLocalDaemon } = await import('../packages/local-runtime/src/manager.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-launcher-death-'));
  const source = path.join(root, 'source');
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const marker = path.join(root, 'candidates');
  await cp(versionHome, source, { recursive: true });
  const original = await readFile(path.join(source, 'daemon.cjs'), 'utf8');
  await writeFile(path.join(source, 'daemon.cjs'), `require('node:fs').appendFileSync(${JSON.stringify(marker)}, process.pid + '\\n'); setTimeout(() => { ${original}\n }, 1200);`);
  const launcher = fork(path.resolve('test/support/manager-launch-child.mjs'), [dataHome, runtimeHome, source], { stdio: 'ignore' });
  try {
    let candidates = [];
    for (let i = 0; i < 100 && !candidates.length; i++) {
      try { candidates = (await readFile(marker, 'utf8')).trim().split('\n').map(Number); } catch {}
      if (!candidates.length) await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(candidates.length, 'the first daemon was spawned');
    launcher.kill('SIGKILL'); await exit(launcher);
    const ready = await ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome: source, version: '0.2.6-fault', timeoutMs: 10000 });
    await new Promise(resolve => setTimeout(resolve, 1700));
    candidates = (await readFile(marker, 'utf8')).trim().split('\n').map(Number);
    assert.ok(candidates.includes(ready.pid));
    for (const pid of candidates.filter(pid => pid !== ready.pid)) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    if (launcher.exitCode === null && launcher.signalCode === null) { launcher.kill('SIGKILL'); await exit(launcher); }
    await stopLocalDaemon({ dataHome, runtimeHome, allowActiveUiSessions: true }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('startup failure closes resources and permits a retry', { timeout: 30000 }, async () => {
  const { startLocalService } = await import('../packages/local-runtime/src/service.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-failed-start-'));
  const options = { dataHome: path.join(root, 'data'), runtimeHome: path.join(root, 'runtime'), versionHome, daemonIdleTimeoutMs: 0 };
  try {
    await assert.rejects(startLocalService({ ...options, beforeAdvertise: () => { throw new Error('injected startup failure'); } }), /injected startup failure/);
    const service = await startLocalService(options);
    await service.close();
    const restarted = await startLocalService(options);
    await restarted.close();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('daemon identity requires credentials and matches the published instance', { timeout: 30000 }, async () => {
  const { readFile } = await import('node:fs/promises');
  const { startLocalService } = await import('../packages/local-runtime/src/service.js');
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-instance-'));
  const runtimeHome = path.join(root, 'runtime');
  let service;
  try {
    service = await startLocalService({ dataHome: path.join(root, 'data'), runtimeHome, versionHome, daemonIdleTimeoutMs: 0 });
    const endpoint = JSON.parse(await readFile(path.join(runtimeHome, 'endpoint.json'), 'utf8'));
    assert.match(endpoint.instanceId, /^[0-9a-f-]{36}$/i);
    assert.equal((await fetch(`${service.url}__cospace/identity`)).status, 403);
    const response = await fetch(`${service.url}__cospace/identity`, { headers: { 'x-cospace-rpc-token': service.rpcToken } });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).instanceId, endpoint.instanceId);
  } finally { await service?.close(); await rm(root, { recursive: true, force: true }); }
});
