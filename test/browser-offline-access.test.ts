import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { IndexedDbReviewStorage } from '../packages/storage-indexeddb/index.ts';

interface RequestEnvelope {
  ok: boolean;
  code?: string;
  result?: unknown;
}
type RuntimeListener = (
  message: unknown,
  sender: { id: string; url?: string },
  respond: (value: unknown) => void,
) => boolean | undefined;
type HostListener = (value: unknown) => void;

/** Narrow a native message payload without leaking `any` into the harness. */
function isRecordPayload(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Exercise actual worker dispatch with simulated native messaging and IndexedDB. */
test('local operations remain available offline and on old hosts, but confirmed conflicts block them', async (context) => {
  let mode: 'missing' | 'old' | 'conflict' | 'current' = 'missing';
  let worker: RuntimeListener | undefined;
  let activeDisconnect: (() => void) | undefined;
  let activeNativeMessage: HostListener | undefined;
  let updateStarts = 0;
  let updateChecks = 0;
  let connections = 0;
  let lastUpdatePayload: unknown;
  let storedHistory: unknown = {};
  const sessionValues: Record<string, unknown> = {};
  let iconColor: string | undefined;
  const assertIconColor = async (color: string) => {
    await setImmediate();
    assert.equal(iconColor, color);
  };
  context.mock.method(globalThis, 'fetch', async () => ({
    blob: async () => new Blob(),
  }));
  const canvas = class {
    getContext() {
      return {
        fillStyle: '',
        drawImage() {},
        beginPath() {},
        arc() {},
        fill() {},
        getImageData() {
          return this.fillStyle;
        },
      };
    }
  };
  Object.defineProperties(globalThis, {
    OffscreenCanvas: { value: canvas, configurable: true },
    createImageBitmap: { value: async () => ({ close() {} }), configurable: true },
  });
  context.after(() => {
    Reflect.deleteProperty(globalThis, 'OffscreenCanvas');
    Reflect.deleteProperty(globalThis, 'createImageBitmap');
  });
  const chromeMock = {
    action: {
      async setIcon({ imageData }: { imageData: Record<number, string> }) {
        iconColor = imageData[16];
      },
    },
    i18n: { getMessage: () => 'en' },
    runtime: {
      lastError: { message: '' },
      id: 'test-extension',
      getURL: (page: string) => `chrome-extension://test-extension/${page}`,
      onMessage: {
        addListener(listener: RuntimeListener) {
          worker = listener;
        },
      },
      onInstalled: { addListener(_listener: () => void) {} },
      onStartup: { addListener(_listener: () => void) {} },
      sendMessage: async (_message: unknown) => undefined,
      connectNative() {
        connections++;
        let onMessage: HostListener | undefined;
        let onDisconnect: (() => void) | undefined;
        activeDisconnect = () => onDisconnect?.();
        return {
          onMessage: {
            addListener(listener: HostListener) {
              onMessage = listener;
              activeNativeMessage = listener;
            },
          },
          onDisconnect: {
            addListener(listener: () => void) {
              onDisconnect = listener;
            },
          },
          postMessage(message: { id: string; method: string; payload?: unknown }) {
            if (message.method === 'status' && mode === 'current') {
              if (isRecordPayload(message.payload) && message.payload.force === true)
                updateChecks++;
              queueMicrotask(() =>
                onMessage?.({
                  id: message.id,
                  result: {
                    currentVersion: '1.0.0',
                    capabilities: ['status', 'check', 'start'],
                    check: { state: 'available', currentVersion: '1.0.0', latestVersion: '1.1.0' },
                    operation: null,
                  },
                }),
              );
              return;
            }
            if (message.method === 'start' && mode === 'current') {
              updateStarts++;
              lastUpdatePayload = message.payload;
              queueMicrotask(() =>
                onMessage?.({
                  id: message.id,
                  result: { operationId: 'AbCdEf0123456789', state: 'downloading' },
                }),
              );
              return;
            }
            if (message.method === 'previewReady') {
              queueMicrotask(() => onMessage?.({ id: message.id, result: {} }));
              return;
            }
            if (message.method !== 'ping') return;
            queueMicrotask(() => {
              if (mode === 'missing') onDisconnect?.();
              else if (mode === 'conflict') {
                onMessage?.({ kind: 'lifecycle', event: 'bridge-in-use' });
                onDisconnect?.();
              } else
                onMessage?.({
                  id: message.id,
                  result: {
                    companionVersion: '1.0.0',
                    negotiatedProtocolVersion: 1,
                    ...(mode === 'current' ? { exclusiveAccess: true } : {}),
                  },
                });
            });
          },
        };
      },
    },
    storage: {
      local: {
        async get(key: string) {
          assert.equal(key, 'cospace.lastSession');
          if (storedHistory instanceof Error) throw storedHistory;
          return storedHistory;
        },
        async set() {},
      },
      session: {
        get: async (key: string) => ({ [key]: sessionValues[key] }),
        set: async (values: Record<string, unknown>) => {
          Object.assign(sessionValues, values);
        },
      },
    },
    alarms: {
      create: async () => undefined,
      clear: async () => true,
      onAlarm: { addListener(_listener: () => void) {} },
    },
  };
  Object.defineProperty(globalThis, 'chrome', { value: chromeMock, configurable: true });
  await import('../apps/browser-extension/background.ts');
  const send = async (message: unknown, url?: string): Promise<RequestEnvelope> => {
    assert.ok(worker);
    return new Promise((resolve) => {
      worker?.(message, { id: 'test-extension', ...(url ? { url } : {}) }, (value) => {
        if (
          typeof value !== 'object' ||
          value === null ||
          !('ok' in value) ||
          typeof value.ok !== 'boolean'
        )
          throw new Error('Invalid response');
        resolve({
          ok: value.ok === true,
          ...('code' in value && typeof value.code === 'string' ? { code: value.code } : {}),
          ...('result' in value ? { result: value.result } : {}),
        });
      });
    });
  };
  await context.test(
    'session history distinguishes an absent key from corrupt or unreadable storage',
    async () => {
      const key = 'cospace.lastSession';
      const history = async (stored: unknown) => {
        storedHistory = stored;
        const response = await send({ type: 'sessions' });
        assert.equal(response.ok, true);
        assert.ok(isRecordPayload(response.result));
        return response.result.history;
      };
      for (const stored of [
        new Error('read failed'),
        null,
        [],
        { [key]: null },
        { [key]: { at: 'invalid' } },
        { [key]: { at: NaN } },
      ])
        assert.deepEqual(await history(stored), { state: 'unknown' });
      assert.deepEqual(await history({ [key]: { at: 123, agent: 'codex' } }), {
        state: 'present',
        at: 123,
      });
      assert.deepEqual(await history({}), { state: 'absent' });
    },
  );
  let treeRevision = 0;
  const create = async () => {
    const result = await send({
      type: 'review-api',
      method: 'createDocument',
      args: { title: 'Local', baseTreeRevision: treeRevision, operationId: crypto.randomUUID() },
    });
    if (result.ok) treeRevision++;
    return result;
  };
  const first = await create();
  assert.equal(first.ok, true, JSON.stringify(first));
  await assertIconColor('#c74640');
  for (const [message, code] of [
    ['Specified native messaging host not found.', 'HOST_NOT_FOUND'],
    ['Access to the specified native messaging host is forbidden.', 'HOST_FORBIDDEN'],
    ['Failed to start native messaging host.', 'HOST_START_FAILED'],
    ['Native host has exited.', 'HOST_EXITED'],
    ['unknown private message', 'EXTENSION_OPERATION_FAILED'],
  ] as const) {
    chromeMock.runtime.lastError.message = message;
    assert.equal((await send({ type: 'bridge-ping' })).code, code);
  }
  chromeMock.runtime.lastError.message = '';
  mode = 'old';
  assert.equal((await send({ type: 'bridge-ping' })).code, 'UPDATE_COMPANION');
  await assertIconColor('#cc8a12');
  assert.equal((await create()).ok, true, 'old host allows document creation');
  activeDisconnect?.();
  mode = 'conflict';
  assert.equal((await send({ type: 'bridge-ping' })).code, 'BRIDGE_IN_USE');
  await assertIconColor('#cc8a12');
  const blocked = await create();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'BRIDGE_IN_USE');
  assert.equal((await send({ type: 'companion-status', force: false })).code, 'BRIDGE_IN_USE');
  assert.equal(
    (await send({ type: 'companion-start' }, 'chrome-extension://test-extension/popup.html')).code,
    'BRIDGE_IN_USE',
  );
  assert.equal(updateStarts, 0);
  mode = 'missing';
  assert.equal((await send({ type: 'bridge-ping' })).ok, false);
  assert.equal((await create()).ok, true, 'a failed retry clears an unconfirmed old conflict');
  const backup = await send({ type: 'backup-export' });
  assert.equal(backup.ok, true, 'local backups are available without a host');
  // A profile above the single-file ceiling leaves through parts: the worker
  // hands out one part per message and keeps the rest behind a token.
  const plan = await send({ type: 'backup-export-plan' });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  const planResult = plan.result as { token?: unknown; parts?: unknown };
  assert.equal(typeof planResult.token, 'string');
  assert.equal(typeof planResult.parts, 'number');
  assert.ok(Number(planResult.parts) >= 1);
  const firstPart = await send({
    type: 'backup-export-part',
    token: planResult.token,
    index: 0,
  });
  assert.equal(firstPart.ok, true);
  assert.equal(typeof firstPart.result, 'string');
  assert.equal(
    (await send({ type: 'backup-export-part', token: planResult.token, index: 99 })).code,
    'INVALID_INPUT',
  );
  assert.equal(
    (await send({ type: 'backup-export-part', token: 'wrong-token', index: 0 })).code,
    'INVALID_INPUT',
  );
  mode = 'current';
  assert.equal((await send({ type: 'bridge-ping' })).ok, true);
  await assertIconColor('#21845a');
  activeDisconnect?.();
  await assertIconColor('#c74640');
  assert.equal((await send({ type: 'bridge-ping' })).ok, true);
  await assertIconColor('#21845a');
  assert.equal((await create()).ok, true, 'verified host allows local operations');
  const summaries = await send({ type: 'review-api', method: 'getDocumentSummaries' });
  assert.equal(summaries.ok, true);
  assert.ok(Array.isArray(summaries.result));
  assert.equal(summaries.result.length, 4);
  assert.equal((await send({ type: 'companion-status', force: false })).ok, true);
  assert.equal((await send({ type: 'companion-status', force: true })).ok, true);
  assert.equal(updateChecks, 1);
  assert.equal((await send({ type: 'companion-start' })).code, 'FORBIDDEN');
  assert.equal(
    (await send({ type: 'companion-start' }, 'chrome-extension://test-extension/popup.html')).ok,
    true,
  );
  assert.equal(updateStarts, 1);
  assert.deepEqual(lastUpdatePayload, { extensionProtocol: { min: 1, max: 1 } });

  // Session announcements are their own message kind, never kernel calls.
  activeNativeMessage?.({
    kind: 'mcp-status',
    instanceId: 'AbCdEf0123456789',
    companionVersion: '1.0.0',
    agent: 'claude-code',
    running: true,
  });
  const listed = await send({ type: 'sessions' });
  assert.equal(listed.ok, true);
  const sessions = (listed.result as { sessions: Array<Record<string, unknown>> }).sessions;
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.instanceId, 'AbCdEf0123456789');
  assert.equal(sessions[0]?.agent, 'claude-code');
  assert.equal(sessions[0]?.companionVersion, '1.0.0');

  activeDisconnect?.();
  const disconnected = await send({ type: 'sessions' });
  assert.equal(disconnected.ok, true);
  assert.equal(
    (disconnected.result as { sessions: unknown[] }).sessions.length,
    0,
    'a native bridge disconnect must drop its live session list',
  );

  activeNativeMessage?.({ kind: 'lifecycle', event: 'restarting' });
  await assertIconColor('#cc8a12');
  assert.equal(typeof sessionValues.companionUpdateReconnectAfter, 'number');
  assert.equal((await send({ type: 'companion-status', force: false })).code, 'SERVICE_DRAINING');
  assert.equal((await create()).ok, true, 'local documents stay available while switching');
  const beforeRestart = connections;
  const workerModule = new URL('../apps/browser-extension/background.ts', import.meta.url);
  workerModule.searchParams.set('restart', '1');
  await import(workerModule.href);
  assert.equal((await send({ type: 'companion-status', force: false })).code, 'SERVICE_DRAINING');
  assert.equal(connections, beforeRestart, 'worker restart respects the saved reconnect window');

  await context.test(
    'backup files preserve Unicode through worker export and restore',
    async (t) => {
      const directory = await mkdtemp(path.join(tmpdir(), 'cospace-backup-files-'));
      t.after(() => rm(directory, { recursive: true, force: true }));
      const originalFactory = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
      t.after(() => {
        if (originalFactory) Object.defineProperty(globalThis, 'indexedDB', originalFactory);
      });
      const exportChunks = IndexedDbReviewStorage.prototype.exportBackupChunks;
      t.mock.method(
        IndexedDbReviewStorage.prototype,
        'exportBackupChunks',
        function (this: IndexedDbReviewStorage) {
          return exportChunks.call(this, 31);
        },
      );
      const openProfile = async (profile: string) => {
        Object.defineProperty(globalThis, 'indexedDB', {
          value: new IDBFactory(),
          configurable: true,
        });
        workerModule.searchParams.set('profile', profile);
        await import(workerModule.href);
      };

      mode = 'missing';
      delete sessionValues.companionUpdateReconnectAfter;
      await openProfile('backup-source');
      const content = '# 备份\n\n' + '😀🚀𠮷\uFEFF'.repeat(25);
      const created = await send({
        type: 'review-api',
        method: 'createDocument',
        args: { content, baseTreeRevision: 0, operationId: crypto.randomUUID() },
      });
      assert.equal(created.ok, true, JSON.stringify(created));
      assert.ok(isRecordPayload(created.result) && typeof created.result.id === 'string');
      const docId = created.result.id;
      const exported = await send({ type: 'backup-export-plan' });
      assert.equal(exported.ok, true);
      assert.ok(isRecordPayload(exported.result));
      const { token, parts } = exported.result;
      assert.ok(typeof token === 'string' && typeof parts === 'number' && parts > 1);
      for (let index = 0; index < parts; index += 1) {
        const part = await send({ type: 'backup-export-part', token, index });
        assert.ok(part.ok && typeof part.result === 'string');
        const bytes = await new Blob([part.result]).arrayBuffer();
        assert.ok(bytes.byteLength <= 31);
        await writeFile(path.join(directory, String(index)), new Uint8Array(bytes));
      }

      await openProfile('backup-target');
      const started = await send({ type: 'backup-import-begin' });
      assert.ok(started.ok && isRecordPayload(started.result));
      const importToken = started.result.token;
      assert.equal(typeof importToken, 'string');
      for (let index = 0; index < parts; index += 1) {
        const bytes = await readFile(path.join(directory, String(index)));
        const text = await new Blob([new Uint8Array(bytes)]).text();
        const received = await send({
          type: 'backup-import-part',
          token: importToken,
          index,
          text,
        });
        assert.equal(received.ok, true, JSON.stringify(received));
      }
      const manifest = exported.result.manifest;
      assert.ok(isRecordPayload(manifest));
      const rejected = await send({
        type: 'backup-import-finish',
        token: importToken,
        manifestText: JSON.stringify({ ...manifest, sha256: '0'.repeat(64) }),
      });
      assert.equal(rejected.code, 'BACKUP_INTEGRITY');
      const absent = await send({ type: 'review-api', method: 'readDocument', args: { docId } });
      assert.equal(absent.result, null);
      const restored = await send({
        type: 'backup-import-finish',
        token: importToken,
        manifestText: JSON.stringify(manifest),
      });
      assert.equal(restored.ok, true, JSON.stringify(restored));
      const document = await send({ type: 'review-api', method: 'readDocument', args: { docId } });
      assert.ok(document.ok && isRecordPayload(document.result), JSON.stringify(document));
      assert.equal(document.result.content, content);
    },
  );
});
