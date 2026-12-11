import 'fake-indexeddb/auto';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

interface RequestEnvelope {
  ok: boolean;
  code?: string;
  result?: unknown;
}
type RuntimeListener = (
  message: unknown,
  sender: { id: string },
  respond: (value: unknown) => void,
) => boolean | undefined;
type HostListener = (value: unknown) => void;

/** Exercise actual worker dispatch with simulated native messaging and IndexedDB. */
test('local operations remain available offline and on old hosts, but confirmed conflicts block them', async () => {
  let mode: 'missing' | 'old' | 'conflict' | 'current' = 'missing';
  let worker: RuntimeListener | undefined;
  let activeDisconnect: (() => void) | undefined;
  const chromeMock = {
    runtime: {
      id: 'test-extension',
      onMessage: {
        addListener(listener: RuntimeListener) {
          worker = listener;
        },
      },
      onInstalled: { addListener(_listener: () => void) {} },
      onStartup: { addListener(_listener: () => void) {} },
      sendMessage: async (_message: unknown) => undefined,
      connectNative() {
        let onMessage: HostListener | undefined;
        let onDisconnect: (() => void) | undefined;
        activeDisconnect = () => onDisconnect?.();
        return {
          onMessage: {
            addListener(listener: HostListener) {
              onMessage = listener;
            },
          },
          onDisconnect: {
            addListener(listener: () => void) {
              onDisconnect = listener;
            },
          },
          postMessage(message: { id: string; method: string }) {
            if (message.method !== 'ping') return;
            queueMicrotask(() => {
              if (mode === 'missing') onDisconnect?.();
              else if (mode === 'conflict') {
                onMessage?.({ kind: 'bridge-in-use' });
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
    alarms: {
      create: async () => undefined,
      clear: async () => true,
      onAlarm: { addListener(_listener: () => void) {} },
    },
  };
  Object.defineProperty(globalThis, 'chrome', { value: chromeMock, configurable: true });
  await import('../apps/browser-extension/background.ts');
  const send = async (message: unknown): Promise<RequestEnvelope> => {
    assert.ok(worker);
    return new Promise((resolve) => {
      worker?.(message, { id: 'test-extension' }, (value) => {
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
  mode = 'old';
  assert.equal((await send({ type: 'bridge-ping' })).code, 'UPDATE_COMPANION');
  assert.equal((await create()).ok, true, 'old host allows document creation');
  activeDisconnect?.();
  mode = 'conflict';
  assert.equal((await send({ type: 'bridge-ping' })).code, 'BRIDGE_IN_USE');
  const blocked = await create();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'BRIDGE_IN_USE');
  mode = 'missing';
  assert.equal((await send({ type: 'bridge-ping' })).ok, false);
  assert.equal((await create()).ok, true, 'a failed retry clears an unconfirmed old conflict');
  const backup = await send({ type: 'backup-export' });
  assert.equal(backup.ok, true, 'local backups are available without a host');
  mode = 'current';
  assert.equal((await send({ type: 'bridge-ping' })).ok, true);
  assert.equal((await create()).ok, true, 'verified host allows local operations');
  const summaries = await send({ type: 'review-api', method: 'getDocumentSummaries' });
  assert.equal(summaries.ok, true);
  assert.ok(Array.isArray(summaries.result));
  assert.equal(summaries.result.length, 4);
});
