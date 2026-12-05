import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
const exec = promisify(execFile);
const cli = path.resolve('apps/local-server/dist/cli.js');

test('isolated CLI startup, debug configuration, safe export and shutdown', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'cospace-diag-process-'));
  const env = { ...process.env, HOME: root, XDG_DATA_HOME: path.join(root, 'runtime'), LOCALAPPDATA: path.join(root, 'runtime'), COSPACE_WEB_HOME: path.join(root, 'data') };
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, timeout: 30000 });
  t.after(async () => { await run('service', 'stop').catch(() => {}); await rm(root, { recursive: true, force: true }); });
  const initial = JSON.parse((await run('diagnostics')).stdout);
  assert.equal(initial.service, 'not_advertised');
  await run('diagnostics', 'debug', '1');
  await run('service', 'start');
  const status = JSON.parse((await run('diagnostics')).stdout);
  assert.equal(status.service, 'running');
  assert.equal(status.dataLayoutVersionNotNewer, true);
  assert.equal(status.logStatus, 'available');
  const output = path.join(root, 'report.json.gz');
  await run('diagnostics', 'export', output);
  const report = JSON.parse(gunzipSync(await readFile(output)).toString());
  assert.ok(report.records.some(record => record.event === 'service.ready'));
  assert.ok(report.records.some(record => record.event === 'database.migration.complete'));
  assert.doesNotMatch(JSON.stringify(report), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  await assert.rejects(run('diagnostics', 'export', output), error => error.stderr.includes('ALREADY_EXISTS'));
  await run('diagnostics', 'debug', 'off');
  await run('service', 'stop');
});

test('a killed daemon restarts from the same profile without losing documents or logs', async t => {
  const { resolveRuntimeHome } = await import('../packages/local-runtime/src/paths.js');
  const { localServiceStatus } = await import('../packages/local-runtime/src/manager.js');
  const root = await mkdtemp(path.join(tmpdir(), 'cospace-diag-crash-'));
  const dataRoot = path.join(root, 'data');
  const dataHome = path.join(dataRoot, 'workbuddy');
  const env = { ...process.env, HOME: root, XDG_DATA_HOME: path.join(root, 'runtime'), LOCALAPPDATA: path.join(root, 'runtime'), COSPACE_WEB_HOME: dataRoot, COSPACE_AGENT: 'workbuddy' };
  const runtimeHome = resolveRuntimeHome({ dataHome, env });
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, timeout: 30000 });
  t.after(async () => { await run('service', 'stop').catch(() => {}); await rm(root, { recursive: true, force: true }); });
  await run('service', 'start');
  const before = await localServiceStatus({ dataHome, runtimeHome });
  assert.equal(before.running, true);
  const secrets = JSON.parse(await readFile(path.join(runtimeHome, 'secrets.json'), 'utf8'));
  const request = (endpoint, method, args) => fetch(`${endpoint.url}cospace-api`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-token': secrets.uiToken }, body: JSON.stringify({ method, args }) }).then(response => response.json());
  const created = await request(before, 'createDocument', { title: 'Isolated crash fixture', operationId: 'crash-fixture-create' });
  assert.ok(created.result?.id);
  assert.ok(before.pid > 1 && before.pid !== process.pid);
  process.kill(before.pid, 'SIGKILL');
  for (let n = 0; n < 40; n++) {
    try { process.kill(before.pid, 0); } catch (error) { if (error.code === 'ESRCH') break; throw error; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await run('service', 'start');
  const after = await localServiceStatus({ dataHome, runtimeHome });
  assert.equal(after.running, true);
  assert.notEqual(after.pid, before.pid);
  const document = await request(after, 'readDocument', { docId: created.result.id });
  assert.match(document.result.content, /Isolated crash fixture/);
  const output = path.join(root, 'after-crash.gz');
  await run('diagnostics', 'export', output);
  const report = JSON.parse(gunzipSync(await readFile(output)).toString());
  assert.ok(report.records.filter(record => record.event === 'service.start').length >= 2);
  assert.ok(report.records.filter(record => record.event === 'service.ready').length >= 2);
  assert.doesNotMatch(JSON.stringify(report), /Isolated crash fixture/);
  await run('service', 'stop');
});

test('diagnostics reports the active sink failing and recovering independently of a log file', async t => {
  const { resolveRuntimeHome } = await import('../packages/local-runtime/src/paths.js');
  const { localServiceStatus } = await import('../packages/local-runtime/src/manager.js');
  const root = await mkdtemp(path.join(tmpdir(), 'cospace-diag-status-'));
  const dataRoot = path.join(root, 'data');
  const dataHome = path.join(dataRoot, 'workbuddy');
  const env = { ...process.env, HOME: root, XDG_DATA_HOME: path.join(root, 'runtime'), LOCALAPPDATA: path.join(root, 'runtime'), COSPACE_WEB_HOME: dataRoot, COSPACE_AGENT: 'workbuddy' };
  const runtimeHome = resolveRuntimeHome({ dataHome, env });
  const run = (...args) => exec(process.execPath, [cli, ...args], { env, timeout: 30000 });
  t.after(async () => { await run('service', 'stop').catch(() => {}); await rm(root, { recursive: true, force: true }); });
  await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
  await writeFile(path.join(runtimeHome, 'logs'), 'unusable log directory');
  await run('service', 'start');
  let summary = JSON.parse((await run('diagnostics')).stdout);
  assert.equal(summary.service, 'running');
  assert.equal(summary.logStatus, 'unavailable');
  await rm(path.join(runtimeHome, 'logs'));
  const endpoint = await localServiceStatus({ dataHome, runtimeHome });
  // A deliberately rejected local request emits a safe event and retries the sink.
  const response = await fetch(`${endpoint.url}__cospace/mcp/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 403);
  for (let n = 0; n < 30; n++) {
    summary = JSON.parse((await run('diagnostics')).stdout);
    if (summary.logStatus === 'available') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(summary.logStatus, 'available');
  assert.equal(summary.logFilePresent, true);
});
