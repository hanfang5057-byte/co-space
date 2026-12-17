import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTestHostApi } from './support/node-host-api.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

test('host raw dispatch validates Review API requests and responses centrally', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-review-contract-'));
  const host = createTestHostApi({ home });
  try {
    const created = await host.dispatchRaw('createDocument', {
      title: 'Contract document',
      operationId: 'create-contract-document',
    });
    assert.ok(isRecord(created) && typeof created.id === 'string');

    // Valid raw-boundary calls work and createComment may omit operationId.
    const comment = await host.dispatchRaw('createComment', {
      docId: created.id,
      quote: 'Contract',
      body: 'Please clarify',
      anchor: { from: 2, to: 10, version: 0 },
    });
    assert.ok(isRecord(comment) && typeof comment.id === 'string');

    // A caller-supplied alternate schema or extra nested field is rejected.
    await assert.rejects(
      host.dispatchRaw('createComment', {
        docId: created.id,
        quote: 'Contract',
        body: 'note',
        anchor: { from: 2, to: 10, version: 0, schema: {} },
      }),
      { code: 'INVALID_INPUT' },
    );
    await assert.rejects(
      host.dispatchRaw('readDocument', {
        docId: created.id,
        schema: { readDocument: {} },
      }),
      { code: 'INVALID_INPUT' },
    );

    // The response gate sits inside the host boundary, not only in the client.
    const original = host.kernel.readReviewDocument;
    Object.defineProperty(host.kernel, 'readReviewDocument', {
      configurable: true,
      value: async () => ({
        id: created.id,
        title: 'Contract document',
        content: 'x',
        version: 0,
        suggestions: [null],
        comments: [123],
      }),
    });
    try {
      await assert.rejects(host.dispatchRaw('readDocument', { docId: created.id }), {
        code: 'INVALID_RESPONSE',
      });
    } finally {
      Object.defineProperty(host.kernel, 'readReviewDocument', {
        configurable: true,
        value: original,
      });
    }
  } finally {
    host.close();
    rmSync(home, { recursive: true, force: true });
  }
});
