import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../packages/transport-http/client.ts';

const response = (status: number, body: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  }) as Response;

/** Run one `api()` call against a stubbed host response. */
async function callWithStatus(
  status: number,
  body: unknown,
): Promise<{ error: Error & Record<string, unknown> }> {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  Object.assign(globalThis, { window: { __COSPACE_LOCAL_TOKEN__: 'test-token' } });
  globalThis.fetch = (async () => response(status, body)) as typeof fetch;
  try {
    await api('getTreeSnapshot', {});
    throw new Error('Expected request to fail');
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { error: error as Error & Record<string, unknown> };
  } finally {
    globalThis.window = originalWindow;
    globalThis.fetch = originalFetch;
  }
}

test('an unknown host method surfaces as an outdated host, not an operator code', async () => {
  const { error } = await callWithStatus(400, {
    error: {
      code: 'METHOD_NOT_FOUND',
      message: '未知操作',
      details: { method: 'getTreeSnapshot' },
    },
  });
  // The page and the host plugin ship the same closed method table, so "unknown
  // method" means the host is running an older build: tell the user to reload it.
  assert.equal(error.code, 'HOST_OUTDATED');
  assert.equal(error.hostCode, 'METHOD_NOT_FOUND');
  assert.equal(typeof error.requestId, 'string');
  assert.match(
    error.requestId as string,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
  );
});

test('ordinary domain errors keep their own code', async () => {
  const { error } = await callWithStatus(409, {
    error: { code: 'VERSION_CONFLICT', message: '版本冲突' },
  });
  assert.equal(error.code, 'VERSION_CONFLICT');
  assert.equal(error.hostCode, 'VERSION_CONFLICT');
});

test('a non-JSON host rejection still maps to a request failure', async () => {
  const { error } = await callWithStatus(502, 'Bad gateway');
  assert.equal(error.code, 'REQUEST_FAILED');
  assert.equal(error.hostCode, 'REQUEST_FAILED');
});
