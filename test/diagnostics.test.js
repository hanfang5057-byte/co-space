import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, mkdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { createDiagnostics, safeErrorCode } from '../packages/diagnostics/src/index.js';
import { createFileSink, exportDiagnostics } from '../packages/local-runtime/src/diagnostics.js';

test('version skew and profile identity stay a closed, path-free vocabulary', () => {
  const records = [];
  const log = createDiagnostics({ sink: x => records.push(x), host: 'dsh', component: 'manager', runtimeId: randomUUID(), appVersion: '0.2.6' });
  log('service.skew', { level: 'warn', outcome: 'success', profileId: '0123456789abcdef', mode: 'dev', buildId: '0123456789ab' });
  log('service.skew', { level: 'warn', profileId: '/home/user/.cospace', mode: 'preview', buildId: 'not-a-build' });
  assert.equal(records.length, 2);
  assert.equal(records[0].event, 'service.skew');
  assert.equal(records[0].profileId, '0123456789abcdef');
  assert.equal(records[0].mode, 'dev');
  assert.equal(records[0].buildId, '0123456789ab');
  // A path, an unknown mode and a malformed build id are dropped, not logged.
  assert.equal(records[1].profileId, undefined);
  assert.equal(records[1].mode, undefined);
  assert.equal(records[1].buildId, undefined);
  assert.doesNotMatch(JSON.stringify(records), /\/home\/user/);
});

test('diagnostics accepts only fixed safe fields and never serializes exceptions', () => {
  const records = [];
  const log = createDiagnostics({ sink: x => records.push(x), host: 'local', component: 'http', runtimeId: randomUUID(), appVersion: '0.2.5' });
  log('request.failure', { level: 'error', errorCode: safeErrorCode({ code: 'SECRET' }), requestId: 'private token', message: 'private document', stack: '/private/path', durationMs: 4 });
  log('arbitrary secret event', { message: 'private' });
  assert.equal(records.length, 1);
  assert.equal(records[0].errorCode, 'INTERNAL_ERROR');
  assert.doesNotMatch(JSON.stringify(records), /private|token|SECRET/);
});

test('file logs rotate and exported records are revalidated without legacy content or overwrite', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diagnostics-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sink = createFileSink(home, { maxFile: 400 });
  const log = createDiagnostics({ sink: r => sink.write(r), host: 'local', component: 'daemon', runtimeId: randomUUID(), appVersion: '0.2.5' });
  for (let i = 0; i < 6; i++) log('service.ready');
  await sink.close();
  if (process.platform !== 'win32') {
    assert.equal((await stat(path.join(home, 'logs'))).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(home, 'logs', 'daemon.jsonl'))).mode & 0o777, 0o600);
  }
  await writeFile(path.join(home, 'daemon.log'), 'old secret document');
  const target = path.join(home, 'report.gz');
  const result = await exportDiagnostics({ runtimeHome: home, destination: target, summary: { service: 'unknown' } });
  assert.ok(result.records > 0);
  const content = gunzipSync(await readFile(target)).toString();
  assert.doesNotMatch(content, /old secret document/);
  assert.ok(JSON.parse(content).records.length <= 5);
  await assert.rejects(exportDiagnostics({ runtimeHome: home, destination: target, summary: {} }), { code: 'EEXIST' });
});

test('unavailable log sink does not throw into application', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diagnostics-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, 'logs'), 'not a directory');
  const sink = createFileSink(home);
  const log = createDiagnostics({ sink: r => sink.write(r), host: 'local', component: 'daemon', runtimeId: randomUUID() });
  assert.doesNotThrow(() => log('service.start'));
  await sink.close();
});

test('HTTP diagnostic correlation accepts UUIDs only and excludes request payloads', async () => {
  const { createHttpHandler } = await import('../packages/transport-http/http-handler.js');
  const { Readable } = await import('node:stream');
  const records = [];
  const log = createDiagnostics({ sink: x => records.push(x), host: 'local', component: 'http', runtimeId: randomUUID() });
  const peer = { identity: 'admitted' };
  const handler = createHttpHandler({ async dispatch(method, args, actualPeer) {
    assert.equal(actualPeer, peer);
    throw Object.assign(new Error('secret document /private token'), { code: 'VERSION_CONFLICT', details: { body: 'secret' } });
  } }, { diagnostics: log });
  async function request(id) {
    const req = Readable.from([Buffer.from(JSON.stringify({ method: 'updateDocument', args: { content: 'secret document' } }))]);
    req.method = 'POST'; req.url = '/cospace-api'; req.headers = { 'x-cospace-request-id': id };
    const headers = {}; const res = { setHeader(key, value) { headers[key] = value; }, writeHead() {}, end() {} };
    await handler(req, res, peer);
    return headers['x-cospace-request-id'];
  }
  const id = randomUUID();
  assert.equal(await request(id), id);
  const generated = await request('secret document');
  assert.notEqual(generated, 'secret document');
  assert.equal(records[0].requestId, id);
  assert.equal(records[0].operation, 'updateDocument');
  assert.equal(records[0].errorCode, 'VERSION_CONFLICT');
  assert.doesNotMatch(JSON.stringify(records), /secret|private|token/);
});

test('database migration and transaction failures emit safe categories while preserving rollback', async t => {
  const { SpaceService } = await import('../packages/review-core/src/space-service.js');
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diagnostics-db-'));
  let space;
  t.after(async () => { space?.close(); await rm(home, { recursive: true, force: true }); });
  const records = [];
  const log = createDiagnostics({ sink: x => records.push(x), host: 'local', component: 'database', runtimeId: randomUUID() });
  space = new SpaceService(home, { diagnostics: log });
  assert.ok(records.some(r => r.event === 'database.migration.complete'));
  space.createDocument({ id: 'doc', content: 'private document', operationId: 'create-op' });
  assert.throws(() => space.updateContent({ docId: 'doc', baseVersion: 99, content: 'private replacement', operationId: 'edit-op' }), { code: 'VERSION_CONFLICT' });
  assert.equal(space.readDocument('doc').content, 'private document');
  assert.ok(records.some(r => r.event === 'database.transaction.failure' && r.errorCode === 'VERSION_CONFLICT'));
  assert.doesNotMatch(JSON.stringify(records), /private|create-op|edit-op/);
});

test('a throwing diagnostic consumer cannot change database behavior', async t => {
  const { SpaceService } = await import('../packages/review-core/src/space-service.js');
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diagnostics-throw-'));
  let space;
  t.after(async () => { space?.close(); await rm(home, { recursive: true, force: true }); });
  space = new SpaceService(home, { diagnostics() { throw new Error('sink failure'); } });
  space.createDocument({ id: 'doc', content: '# hello', operationId: 'create-op' });
  assert.equal(space.readDocument('doc').content, '# hello');
});

test('hostile error getters and fields cannot escape diagnostics sanitization', () => {
  const hostile = Object.defineProperty({}, 'code', { get() { throw new Error('secret'); } });
  assert.equal(safeErrorCode(hostile), 'INTERNAL_ERROR');
  const records = [];
  const log = createDiagnostics({ sink: x => records.push(x), host: 'local', component: 'http', runtimeId: randomUUID() });
  assert.doesNotThrow(() => log('request.failure', Object.defineProperty({}, 'level', { get() { throw new Error('secret'); } })));
  assert.equal(records.length, 0);
});

test('page diagnostic buffer is bounded and copied without exposing caller fields', async () => {
  const { browserDiagnostic, browserDiagnosticsSnapshot } = await import('../packages/diagnostics/src/browser.js');
  for (let i = 0; i < 120; i++) browserDiagnostic('request.failure', { errorCode: 'REQUEST_FAILED', message: 'secret token', count: i });
  const snapshot = browserDiagnosticsSnapshot();
  assert.equal(snapshot.length, 100);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret|token/);
  snapshot[0].event = 'modified';
  assert.notEqual(browserDiagnosticsSnapshot()[0].event, 'modified');
});

test('debug events require an unexpired explicit deadline', () => {
  const records = [];
  let deadline = 0;
  const log = createDiagnostics({ sink: x => records.push(x), host: 'local', component: 'sse', runtimeId: randomUUID(), debugUntil: () => deadline });
  log('stream.open', { level: 'debug' });
  deadline = Date.now() + 1000;
  log('stream.open', { level: 'debug' });
  deadline = Date.now() - 1;
  log('stream.close', { level: 'debug' });
  assert.equal(records.length, 1);
  assert.equal(records[0].event, 'stream.open');
});

test('schema migration records backup phases without recording its path or contents', async t => {
  const { ReviewStore } = await import('../packages/review-core/src/review-core.js');
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diag-backup-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'review.sqlite');
  let store = new ReviewStore(file);
  store.createDocument({ id: 'private-id', content: 'private body', operationId: 'first' });
  store.db.prepare("UPDATE space_meta SET value='markdown-text-v2' WHERE key='schema'").run();
  store.close();
  const records = [];
  const diagnostics = createDiagnostics({ sink: x => records.push(x), host: 'local', component: 'database', runtimeId: randomUUID() });
  store = new ReviewStore(file, { diagnostics });
  try {
    assert.equal(store.readDocument('private-id').content, 'private body');
    assert.ok(records.some(r => r.event === 'database.backup.start'));
    assert.ok(records.some(r => r.event === 'database.backup.complete'));
    assert.doesNotMatch(JSON.stringify(records), /private|review\.sqlite|backup-/);
  } finally { store.close(); }
});

test('DSH native tools emit only safe operation metadata', async () => {
  const { toToolDefinition } = await import('../adapters/dsh/server/native-tools.js');
  const records = [];
  const log = createDiagnostics({ sink: x => records.push(x), host: 'dsh', component: 'mcp', runtimeId: randomUUID() });
  const tool = toToolDefinition('space_document_read', { description: '', inputSchema: {}, async execute() { throw Object.assign(new Error('private text'), { code: 'VERSION_CONFLICT' }); } }, log);
  await assert.rejects(tool.execute({ text: 'secret' }));
  assert.equal(records[0].operation, 'space_document_read');
  assert.equal(records[0].errorCode, 'VERSION_CONFLICT');
  assert.doesNotMatch(JSON.stringify(records), /private|secret/);
});

test('MCP-to-daemon RPC forwards the same random request identifier', async t => {
  const { createRemoteServices } = await import('../packages/local-runtime/src/mcp-client.js');
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let requestId;
  globalThis.fetch = async (_url, options) => { requestId = options.headers['x-cospace-request-id']; return { ok: true, async json() { return { result: 'ok' }; } }; };
  const records = [];
  const log = createDiagnostics({ sink: x => records.push(x), host: 'local', component: 'mcp', runtimeId: randomUUID() });
  const remote = createRemoteServices({ url: 'http://127.0.0.1:1/', rpcToken: 'secret-token' }, log);
  assert.equal(await remote.space.readDocument('private-id'), 'ok');
  assert.equal(records[0].requestId, requestId);
  assert.equal(records[0].operation, 'readDocument');
  assert.doesNotMatch(JSON.stringify(records), /private|secret/);
});

test('database lock contention receives a stable SQLite error code', async t => {
  const { ReviewStore } = await import('../packages/review-core/src/review-core.js');
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diag-lock-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'review.sqlite');
  const records = [];
  const log = createDiagnostics({ sink: x => records.push(x), host: 'local', component: 'database', runtimeId: randomUUID() });
  const first = new ReviewStore(file), second = new ReviewStore(file, { diagnostics: log });
  try {
    second.db.exec('PRAGMA busy_timeout=0');
    first.db.exec('BEGIN IMMEDIATE');
    assert.throws(() => second.createDocument({ id: 'id', content: 'secret', operationId: 'op' }));
    assert.ok(records.some(record => record.event === 'database.transaction.failure' && record.errorCode === 'SQLITE_BUSY'));
    assert.doesNotMatch(JSON.stringify(records), /secret/);
  } finally { first.db.exec('ROLLBACK'); first.close(); second.close(); }
});

test('a temporarily unwritable sink reports the exact dropped event count after recovery', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diag-recovery-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, 'logs'), 'not a directory');
  const sink = createFileSink(home);
  const log = createDiagnostics({ sink: value => sink.write(value), host: 'local', component: 'daemon', runtimeId: randomUUID() });
  log('service.start'); log('service.ready');
  await sink.drain();
  assert.equal(sink.status(), 'unavailable');
  // A second failed flush must keep the earlier count, including the summary
  // that could not itself be written.
  log('service.stop');
  await sink.drain();
  await rm(path.join(home, 'logs'));
  log('service.ready');
  await sink.close();
  assert.equal(sink.status(), 'available');
  const entries = (await readFile(path.join(home, 'logs', 'daemon.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(entries[0].event, 'diagnostics.dropped');
  assert.equal(entries[0].count, 3);
  assert.equal(entries[1].event, 'service.ready');
});

test('diagnostic export remains available when its log directory is unusable', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diag-partial-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, 'logs'), 'not a directory');
  const target = path.join(home, 'report.gz');
  const result = await exportDiagnostics({ runtimeHome: home, destination: target, summary: { service: 'unknown' } });
  assert.equal(result.records, 0);
  const report = JSON.parse(gunzipSync(await readFile(target)).toString());
  assert.ok(report.manifest.missing.includes('daemon logs unavailable'));
  assert.equal(report.summary.service, 'unknown');
});

test('concurrent log rotation and export remain bounded and safe', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diag-race-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const sink = createFileSink(home, { maxFile: 512 });
  const log = createDiagnostics({ sink: value => sink.write(value), host: 'local', component: 'daemon', runtimeId: randomUUID() });
  let running = true;
  const writer = (async () => { while (running) { for (let n = 0; n < 20; n++) log('service.ready', { message: 'secret fixture' }); await new Promise(resolve => setImmediate(resolve)); } })();
  try {
    for (let n = 0; n < 10; n++) {
      const target = path.join(home, `report-${n}.gz`);
      await exportDiagnostics({ runtimeHome: home, destination: target, summary: { service: 'unknown', secret: 'do not export' } });
      const data = await readFile(target);
      assert.ok(data.length < 10 * 1024 * 1024);
      const report = JSON.parse(gunzipSync(data).toString());
      assert.ok(Array.isArray(report.records));
      assert.doesNotMatch(JSON.stringify(report), /secret fixture|do not export/);
    }
  } finally { running = false; await writer; await sink.close(); }
});
