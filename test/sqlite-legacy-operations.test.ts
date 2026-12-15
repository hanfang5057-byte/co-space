import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ReviewKernel } from '../packages/review-core/index.ts';
import { SqliteReviewStorage } from '../packages/storage-sqlite/src/review-storage.ts';

const digest = (payload: unknown) =>
  createHash('sha256').update(JSON.stringify(payload)).digest('hex');

/**
 * Historical operation fingerprints still replay through the current storage.
 * These rows use the retired action names only as migration inputs; the
 * operations themselves run through the current kernel transaction path.
 */
test('historical operation fingerprints replay for the supported legacy actions', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-legacy-operations-'));
  const storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'));
  const kernel = new ReviewKernel(storage);
  const insert = (id: string, oldPayload: unknown, result: unknown = { legacy: id }) => {
    storage.db
      .prepare('INSERT INTO review_kernel_operations(id,fingerprint,result,legacy) VALUES(?,?,?,1)')
      .run(id, digest(oldPayload), JSON.stringify(result));
  };
  try {
    insert('legacy-propose', {
      action: 'propose',
      docId: 'doc',
      baseVersion: 0,
      from: 0,
      to: 1,
      expected: 'a',
      replacement: 'A',
      author: 'claude',
      explanation: 'keep it short',
    });
    assert.deepEqual(
      kernel.propose({
        docId: 'doc',
        baseVersion: 0,
        from: 0,
        to: 1,
        expected: 'a',
        replacement: 'A',
        author: 'Claude',
        explanation: ' keep it short ',
        operationId: 'legacy-propose',
      }),
      { legacy: 'legacy-propose' },
    );

    insert('legacy-propose-unknown', {
      action: 'propose',
      docId: 'doc',
      baseVersion: 0,
      from: 0,
      to: 1,
      expected: 'a',
      replacement: 'A',
      author: 'agent',
      explanation: '',
    });
    assert.deepEqual(
      kernel.propose({
        docId: 'doc',
        baseVersion: 0,
        from: 0,
        to: 1,
        expected: 'a',
        replacement: 'A',
        author: 'Mystery',
        operationId: 'legacy-propose-unknown',
      }),
      { legacy: 'legacy-propose-unknown' },
    );

    insert('legacy-propose-without-author', {
      action: 'propose',
      docId: 'doc',
      baseVersion: 0,
      from: 0,
      to: 1,
      expected: 'a',
      replacement: 'A',
      author: 'agent',
      explanation: '',
    });
    assert.deepEqual(
      kernel.propose({
        docId: 'doc',
        baseVersion: 0,
        from: 0,
        to: 1,
        expected: 'a',
        replacement: 'A',
        operationId: 'legacy-propose-without-author',
      }),
      { legacy: 'legacy-propose-without-author' },
    );

    insert('legacy-propose-with-comment', {
      action: 'propose',
      docId: 'doc',
      baseVersion: 0,
      from: 0,
      to: 1,
      expected: 'a',
      replacement: 'A',
      author: 'agent',
      explanation: '',
    });
    assert.deepEqual(
      kernel.proposeWithComment({
        docId: 'doc',
        baseVersion: 0,
        from: 0,
        to: 1,
        expected: 'a',
        replacement: 'A',
        commentId: 'comment',
        operationId: 'legacy-propose-with-comment',
      }),
      { legacy: 'legacy-propose-with-comment' },
    );

    insert('legacy-decide', {
      action: 'decide',
      docId: 'doc',
      suggestionId: 'suggestion',
      decision: 'accept',
    });
    assert.deepEqual(
      kernel.decide({
        docId: 'doc',
        suggestionId: 'suggestion',
        decision: 'accept',
        operationId: 'legacy-decide',
      }),
      { legacy: 'legacy-decide' },
    );

    insert('legacy-update', {
      action: 'edit',
      docId: 'doc',
      baseVersion: 0,
      content: 'legacy body',
    });
    assert.deepEqual(
      kernel.updateContent({
        docId: 'doc',
        baseVersion: 0,
        content: 'legacy body',
        operationId: 'legacy-update',
      }),
      { legacy: 'legacy-update' },
    );

    insert('legacy-folder', {
      action: 'create-folder',
      parentId: null,
      name: 'Legacy folder',
    });
    assert.deepEqual(
      kernel.createFolder({
        parentId: null,
        name: 'Legacy folder',
        baseTreeRevision: 0,
        operationId: 'legacy-folder',
      }),
      { legacy: 'legacy-folder' },
    );

    insert('legacy-save-global', {
      key: 'global',
      content: 'legacy rule',
      baseVersion: 0,
    });
    assert.deepEqual(
      kernel.saveInstructions({
        scope: 'global',
        content: 'legacy rule',
        baseVersion: 0,
        operationId: 'legacy-save-global',
      }),
      { legacy: 'legacy-save-global' },
    );

    insert('legacy-save-document', {
      key: 'doc:doc',
      content: 'legacy rule',
      baseVersion: 0,
    });
    assert.deepEqual(
      kernel.saveInstructions({
        scope: 'document',
        docId: 'doc',
        content: 'legacy rule',
        baseVersion: 0,
        operationId: 'legacy-save-document',
      }),
      { legacy: 'legacy-save-document' },
    );

    insert(
      'legacy-create-with-parent',
      { action: 'create', id: 'prior-doc', content: 'legacy body', parentId: 'folder' },
      { id: 'prior-doc' },
    );
    assert.deepEqual(
      kernel.createDocument({
        content: 'legacy body',
        parentId: 'folder',
        operationId: 'legacy-create-with-parent',
      }),
      { id: 'prior-doc' },
    );

    storage.db
      .prepare('INSERT INTO review_kernel_operations(id,fingerprint,result,legacy) VALUES(?,?,?,1)')
      .run(
        'legacy-invalid-result',
        digest({ action: 'create', content: 'legacy body' }),
        'not-json',
      );
    assert.throws(
      () =>
        kernel.createDocument({
          content: 'legacy body',
          operationId: 'legacy-invalid-result',
        }),
      { code: 'OPERATION_ID_CONFLICT' },
    );

    insert('legacy-unsupported-operation', { unsupported: true });
    assert.throws(
      () =>
        kernel.createComment({
          docId: 'doc',
          quote: 'a',
          body: 'legacy comment',
          anchor: { from: 0, to: 1, version: 0 },
          operationId: 'legacy-unsupported-operation',
        }),
      { code: 'OPERATION_ID_CONFLICT' },
    );
  } finally {
    storage.close();
    rmSync(home, { recursive: true, force: true });
  }
});
