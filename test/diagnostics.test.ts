import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createDiagnostics,
  safeErrorCode,
  safeFaultDomain,
  type DiagnosticRecord,
} from '../packages/diagnostics/src/index.ts';
import { createServices, SpaceService } from './support/node-services.ts';

test('version skew and profile identity stay a closed, path-free vocabulary', () => {
  const records: DiagnosticRecord[] = [];
  const log = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'dsh',
    component: 'manager',
    runtimeId: randomUUID(),
    appVersion: '0.2.6',
  });
  log('service.skew', {
    level: 'warn',
    outcome: 'success',
    profileId: '0123456789abcdef',
    mode: 'dev',
    buildId: '0123456789ab',
  });
  log('service.skew', {
    level: 'warn',
    profileId: '/home/user/.cospace',
    mode: 'preview',
    buildId: 'not-a-build',
  });
  assert.equal(records.length, 2);
  assert.equal(records[0]!.event, 'service.skew');
  assert.equal(records[0]!.profileId, '0123456789abcdef');
  assert.equal(records[0]!.mode, 'dev');
  assert.equal(records[0]!.buildId, '0123456789ab');
  // A path, an unknown mode and a malformed build id are dropped, not logged.
  assert.equal(records[1]!.profileId, undefined);
  assert.equal(records[1]!.mode, undefined);
  assert.equal(records[1]!.buildId, undefined);
  assert.doesNotMatch(JSON.stringify(records), /\/home\/user/);
});

test('document change sync records failed recovery attempts with the shared vocabulary', () => {
  const records: DiagnosticRecord[] = [];
  const log = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'browser',
    component: 'browser',
    runtimeId: randomUUID(),
  });
  // Channel state reuses the stream event the SSE transport already publishes.
  log('stream.state', { outcome: 'connected' });
  log('sync.failure', {
    level: 'warn',
    outcome: 'failure',
    operation: 'getDocumentSummaries',
    errorCode: 'INVALID_INPUT',
    faultDomain: 'edge',
  });
  // Drift is dropped, not recorded: the vocabulary stays closed and safe.
  log('sync.failure', {
    level: 'warn',
    operation: 'not-a-method',
    errorCode: 'SECRET',
    message: 'private document',
  });
  assert.equal(records.length, 3);
  assert.equal(records[0]!.event, 'stream.state');
  assert.equal(records[0]!.outcome, 'connected');
  assert.equal(records[1]!.event, 'sync.failure');
  assert.equal(records[1]!.operation, 'getDocumentSummaries');
  assert.equal(records[1]!.errorCode, 'INVALID_INPUT');
  assert.equal(records[2]!.operation, undefined);
  assert.equal(records[2]!.errorCode, undefined);
  assert.doesNotMatch(JSON.stringify(records), /SECRET|not-a-method|private document/);
});

test('diagnostics accepts only fixed safe fields and never serializes exceptions', () => {
  const records: DiagnosticRecord[] = [];
  const log = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'local',
    component: 'http',
    runtimeId: randomUUID(),
    appVersion: '0.2.5',
  });
  log('request.failure', {
    level: 'error',
    errorCode: safeErrorCode({ code: 'SECRET' }),
    requestId: 'private token',
    message: 'private document',
    stack: '/private/path',
    durationMs: 4,
  });
  log('arbitrary secret event', { message: 'private' });
  assert.equal(records.length, 1);
  assert.equal(records[0]!.errorCode, 'INTERNAL_ERROR');
  assert.doesNotMatch(JSON.stringify(records), /private|token|SECRET/);
});

test('fault domains distinguish core, edge and external failures without trusting arbitrary labels', () => {
  assert.equal(
    safeFaultDomain(Object.assign(new Error('private'), { code: 'VERSION_CONFLICT' })),
    'core',
  );
  assert.equal(
    safeFaultDomain(Object.assign(new Error('private'), { code: 'REQUEST_FAILED' })),
    'edge',
  );
  assert.equal(
    safeFaultDomain(Object.assign(new Error('private'), { code: 'EACCES' })),
    'external',
  );
  assert.equal(
    safeFaultDomain(Object.assign(new Error('private'), { code: 'SECRET', faultDomain: 'core' })),
    'core',
  );
  const records: DiagnosticRecord[] = [];
  const log = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'browser-extension',
    component: 'browser',
    runtimeId: randomUUID(),
  });
  log('request.failure', { errorCode: 'VERSION_CONFLICT', faultDomain: 'core' });
  log('request.failure', { errorCode: 'INTERNAL_ERROR', faultDomain: 'secret-domain' });
  assert.equal(records.length, 2);
  assert.equal(records[0]!.faultDomain, 'core');
  assert.equal(records[1]!.faultDomain, undefined);
});

test('MCP public errors preserve a typed core fault domain across the transport boundary', async () => {
  const { publicError } = await import('../packages/transport-mcp/handlers.ts');
  const error = Object.assign(new Error('Version conflict'), {
    code: 'VERSION_CONFLICT',
    faultDomain: 'core',
  });
  assert.equal(publicError(error).faultDomain, 'core');
  const unknown = Object.assign(new Error('Unexpected'), {
    code: 'SECRET',
    faultDomain: 'attacker-value',
  });
  assert.equal(publicError(unknown).faultDomain, 'unknown');
});

test('HTTP diagnostic correlation accepts UUIDs only and excludes request payloads', async () => {
  const { createHttpHandler } = await import('../packages/transport-http/http-handler.ts');
  const { Readable } = await import('node:stream');
  const records: DiagnosticRecord[] = [];
  const log = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'local',
    component: 'http',
    runtimeId: randomUUID(),
  });
  const peer = { identity: 'admitted' };
  const handler = createHttpHandler(
    {
      async dispatchRaw(_method: unknown, _args: unknown, actualPeer: unknown) {
        assert.equal(actualPeer, peer);
        throw Object.assign(new Error('secret document /private token'), {
          code: 'VERSION_CONFLICT',
          details: { body: 'secret' },
        });
      },
    },
    { diagnostics: log },
  );
  async function request(id: string) {
    const req = Object.assign(
      Readable.from([
        Buffer.from(
          JSON.stringify({ method: 'updateDocument', args: { content: 'secret document' } }),
        ),
      ]),
      { method: 'POST', url: '/cospace-api', headers: { 'x-cospace-request-id': id } },
    );
    const headers: Record<string, string | number | readonly string[]> = {};
    let body = '';
    const res = {
      setHeader(key: string, value: string | number | readonly string[]) {
        headers[key] = value;
      },
      writeHead() {},
      end(value?: string) {
        body = value ?? '';
      },
    };
    await handler(req, res, peer);
    return { requestId: headers['x-cospace-request-id'], body: JSON.parse(body) };
  }
  const id = randomUUID();
  const first = await request(id);
  assert.equal(first.requestId, id);
  assert.equal(first.body.error.faultDomain, 'core');
  const second = await request('secret document');
  assert.notEqual(second.requestId, 'secret document');
  assert.equal(records[0]!.requestId, id);
  assert.equal(records[0]!.operation, 'updateDocument');
  assert.equal(records[0]!.errorCode, 'VERSION_CONFLICT');
  assert.equal(records[0]!.faultDomain, 'core');
  assert.equal(records[0]!.outcome, 'rejected');
  assert.doesNotMatch(JSON.stringify(records), /secret|private|token/);
});

test('expected stale decisions are recorded as rejected outcomes, not request failures', async () => {
  const { createHttpHandler } = await import('../packages/transport-http/http-handler.ts');
  const { Readable } = await import('node:stream');
  const records: DiagnosticRecord[] = [];
  const log = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'local',
    component: 'http',
    runtimeId: randomUUID(),
  });
  const handler = createHttpHandler(
    {
      async dispatchRaw() {
        return { status: 'conflicted', document: { id: 'doc' } };
      },
    },
    { diagnostics: log },
  );
  const req = Readable.from([
    Buffer.from(
      JSON.stringify({
        method: 'decide',
        args: { docId: 'doc', suggestionId: 's', decision: 'accept' },
      }),
    ),
  ]);
  Object.assign(req, { method: 'POST', url: '/cospace-api', headers: {} });
  const res = { setHeader() {}, writeHead() {}, end() {} };
  await handler(req, res);
  assert.equal(records.length, 1);
  assert.equal(records[0]!.event, 'request.complete');
  assert.equal(records[0]!.outcome, 'rejected');
  assert.equal(records[0]!.errorCode, 'DECISION_CONFLICT');
  assert.equal(records[0]!.faultDomain, 'core');
});

test('database migration is logged while expected core rejections preserve rollback', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diagnostics-db-'));
  const records: DiagnosticRecord[] = [];
  const log = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'local',
    component: 'database',
    runtimeId: randomUUID(),
  });
  // Historical data construction: a legacy profile is opened by the current
  // storage so the migration event and its rollback behavior are exercised.
  const legacy = new SpaceService(home);
  legacy.createDocument({ id: 'doc', content: 'private document', operationId: 'legacy-seed' });
  legacy.close();
  const services = createServices(home, { diagnostics: log });
  const { space } = services;
  t.after(async () => {
    services.close();
    await rm(home, { recursive: true, force: true });
  });
  assert.ok(records.some((r) => r.event === 'database.migration.complete'));
  assert.throws(
    () =>
      space.updateContent({
        docId: 'doc',
        baseVersion: 99,
        content: 'private replacement',
        operationId: 'edit-op',
      }),
    { code: 'VERSION_CONFLICT' },
  );
  assert.equal(space.readDocument('doc')!.content, 'private document');
  assert.ok(
    !records.some(
      (r) => r.event === 'database.transaction.failure' && r.errorCode === 'VERSION_CONFLICT',
    ),
  );
  assert.doesNotMatch(JSON.stringify(records), /private|edit-op/);
});

test('a throwing diagnostic consumer cannot change database behavior', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diagnostics-throw-'));
  const services = createServices(home, {
    diagnostics() {
      throw new Error('sink failure');
    },
  });
  t.after(async () => {
    services.close();
    await rm(home, { recursive: true, force: true });
  });

  const document = services.space.createDocument({
    content: '# hello',
    operationId: 'create-op',
  });
  assert.equal(services.space.readDocument(document.id)!.content, '# hello');
});

test('hostile error getters and fields cannot escape diagnostics sanitization', () => {
  const hostile = Object.defineProperty({}, 'code', {
    get() {
      throw new Error('secret');
    },
  });
  assert.equal(safeErrorCode(hostile), 'INTERNAL_ERROR');
  const records: DiagnosticRecord[] = [];
  const log = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'local',
    component: 'http',
    runtimeId: randomUUID(),
  });
  assert.doesNotThrow(() =>
    log(
      'request.failure',
      Object.defineProperty({}, 'level', {
        get() {
          throw new Error('secret');
        },
      }),
    ),
  );
  assert.equal(records.length, 0);
});

test('page diagnostic buffer is bounded and copied without exposing caller fields', async () => {
  const { browserDiagnostic, browserDiagnosticsSnapshot } =
    await import('../packages/diagnostics/src/browser.ts');
  for (let i = 0; i < 120; i++)
    browserDiagnostic('request.failure', {
      errorCode: 'REQUEST_FAILED',
      message: 'secret token',
      count: i,
    });
  const snapshot = browserDiagnosticsSnapshot();
  assert.equal(snapshot.length, 100);
  assert.doesNotMatch(JSON.stringify(snapshot), /secret|token/);
  snapshot[0]!.event = 'modified';
  assert.notEqual(browserDiagnosticsSnapshot()[0]!.event, 'modified');
});

test('debug events require an unexpired explicit deadline', () => {
  const records: DiagnosticRecord[] = [];
  let deadline = 0;
  const log = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'local',
    component: 'sse',
    runtimeId: randomUUID(),
    debugUntil: () => deadline,
  });
  log('stream.open', { level: 'debug' });
  deadline = Date.now() + 1000;
  log('stream.open', { level: 'debug' });
  deadline = Date.now() - 1;
  log('stream.close', { level: 'debug' });
  assert.equal(records.length, 1);
  assert.equal(records[0]!.event, 'stream.open');
});

test('schema migration records backup phases without recording its path or contents', async (t) => {
  const { ReviewStore } = await import('../packages/storage-sqlite/src/review-core.ts');
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diag-backup-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'review.sqlite');
  let store = new ReviewStore(file);
  store.createDocument({ id: 'private-id', content: 'private body', operationId: 'first' });
  store.db.prepare("UPDATE space_meta SET value='markdown-text-v2' WHERE key='schema'").run();
  store.close();
  const records: DiagnosticRecord[] = [];
  const diagnostics = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'local',
    component: 'database',
    runtimeId: randomUUID(),
  });
  store = new ReviewStore(file, { diagnostics });
  try {
    assert.equal(store.readDocument('private-id').content, 'private body');
    assert.ok(records.some((r) => r.event === 'database.backup.start'));
    assert.ok(records.some((r) => r.event === 'database.backup.complete'));
    assert.doesNotMatch(JSON.stringify(records), /private|review\.sqlite|backup-/);
  } finally {
    store.close();
  }
});

test('DSH native tools emit only safe operation metadata', async () => {
  const { toToolDefinition } = await import('../adapters/dsh/server/native-tools.ts');
  const records: DiagnosticRecord[] = [];
  const log = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'dsh',
    component: 'mcp',
    runtimeId: randomUUID(),
  });
  const tool = toToolDefinition(
    'space_document_read',
    {
      description: '',
      inputSchema: {},
      async execute() {
        throw Object.assign(new Error('private text'), { code: 'VERSION_CONFLICT' });
      },
    },
    log,
  );
  await assert.rejects(tool.execute({ text: 'secret' }));
  assert.equal(records[0]!.operation, 'space_document_read');
  assert.equal(records[0]!.errorCode, 'VERSION_CONFLICT');
  assert.doesNotMatch(JSON.stringify(records), /private|secret/);
});

test('database lock contention receives a stable SQLite error code', async (t) => {
  const { ReviewStore } = await import('../packages/storage-sqlite/src/review-core.ts');
  const home = await mkdtemp(path.join(tmpdir(), 'cospace-diag-lock-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'review.sqlite');
  const records: DiagnosticRecord[] = [];
  const log = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'local',
    component: 'database',
    runtimeId: randomUUID(),
  });
  const first = new ReviewStore(file),
    second = new ReviewStore(file, { diagnostics: log });
  try {
    second.db.exec('PRAGMA busy_timeout=0');
    first.db.exec('BEGIN IMMEDIATE');
    assert.throws(() => second.createDocument({ id: 'id', content: 'secret', operationId: 'op' }));
    assert.ok(
      records.some(
        (record) =>
          record.event === 'database.transaction.failure' && record.errorCode === 'SQLITE_BUSY',
      ),
    );
    assert.doesNotMatch(JSON.stringify(records), /secret/);
  } finally {
    first.db.exec('ROLLBACK');
    first.close();
    second.close();
  }
});

test('the resolved profile home is recorded as a closed vocabulary without the path', () => {
  const records: DiagnosticRecord[] = [];
  const log = createDiagnostics({
    sink: (x) => records.push(x),
    host: 'dsh',
    component: 'dsh',
    runtimeId: randomUUID(),
  });
  log('profile.home', {
    level: 'warn',
    profileId: '0123456789abcdef',
    profileSource: 'env:COSPACE_WEB_HOME',
    profileLocation: 'outside-home',
    profilePresence: 'present',
  });
  log('profile.home', {
    profileId: '/Users/someone/.cospace/agents/dsh',
    profileSource: '/tmp/elsewhere',
    profileLocation: 'somewhere-else',
    profilePresence: 'maybe',
  });
  assert.equal(records.length, 2);
  assert.equal(records[0]!.event, 'profile.home');
  assert.equal(records[0]!.profileSource, 'env:COSPACE_WEB_HOME');
  assert.equal(records[0]!.profileLocation, 'outside-home');
  assert.equal(records[0]!.profilePresence, 'present');
  assert.equal(records[1]!.profileId, undefined, 'a path is never accepted as a profile id');
  assert.equal(records[1]!.profileSource, undefined);
  assert.equal(records[1]!.profileLocation, undefined);
  assert.doesNotMatch(JSON.stringify(records), /Users|tmp/);
});

test('retired Local Server codes fall back to the safe unknown error', () => {
  for (const suffix of [
    'RUNTIME_MISSING',
    'START_TIMEOUT',
    'UNAVAILABLE',
    'PROTOCOL_MISMATCH',
    'VERSION_MISMATCH',
    'BUILD_MISMATCH',
    'REQUEST_FAILED',
    'SESSION_FAILED',
  ]) {
    assert.equal(safeErrorCode({ code: 'LOCAL_SERVER_' + suffix }), 'INTERNAL_ERROR');
  }
});
