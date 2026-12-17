import assert from 'node:assert/strict';
import type { ReviewDocument, ReviewTreeNode } from '../packages/review-core/index.ts';
import { ReviewKernel } from '../packages/review-core/index.ts';
import { IndexedDbReviewStorage } from '../packages/storage-indexeddb/index.ts';
import { SqliteReviewStorage } from '../packages/storage-sqlite/src/review-storage.ts';
import { seedStoredTreeRevision, withBackends } from './support/storage.ts';
import type { StorageHarness } from './support/storage.ts';

async function createDocument(harness: StorageHarness, operationId = 'create-doc') {
  return harness.kernel.createDocument({
    content: 'abcdef',
    baseTreeRevision: 0,
    operationId,
  });
}

async function createComment(
  harness: StorageHarness,
  docId: string,
  operationId = 'create-comment',
  body = 'Please revise',
) {
  return harness.kernel.createComment({
    docId,
    quote: 'abc',
    body,
    anchor: { from: 0, to: 3, version: 0 },
    operationId,
  });
}

function reopenedKernel(harness: StorageHarness): {
  kernel: ReviewKernel;
  close: () => void;
} {
  if (harness.name === 'SQLite') {
    const storage = new SqliteReviewStorage(harness.databasePath!);
    return { kernel: new ReviewKernel(storage), close: () => storage.close() };
  }
  const storage = new IndexedDbReviewStorage({ indexedDB: harness.factory! });
  return { kernel: new ReviewKernel(storage), close: () => {} };
}

withBackends('completed batch send history survives deleting a sent comment', async (harness) => {
  const document = await createDocument(harness, 'create-send-history');
  const first = await createComment(harness, document.id, 'comment-a', 'First');
  const second = await createComment(harness, document.id, 'comment-b', 'Second');
  await harness.kernel.prepareSend({
    docId: document.id,
    commentIds: [first.id, second.id],
    sessionId: 'session-history',
    operationId: 'send-history',
  });
  await harness.kernel.finishSend({ operationId: 'send-history', status: 'sent' });
  const beforeDelete = await harness.storage.readDocument(document.id);
  const history = structuredClone(
    beforeDelete?.comments.find((item) => item.id === second.id)?.send,
  );
  assert.ok(history);
  assert.equal(history.status, 'sent');
  await harness.kernel.deleteComment({
    docId: document.id,
    commentId: first.id,
    operationId: 'delete-sent-a',
  });

  const reread = await harness.storage.readDocument(document.id);
  assert.ok(reread);
  assert.equal(reread.comments.length, 1);
  assert.equal(reread.comments[0]?.id, second.id);
  assert.deepEqual(reread.comments[0]?.send, history);
  assert.deepEqual(
    reread.comments[0]?.send?.commentIds,
    [first.id, second.id],
    'the immutable send snapshot keeps the deleted recipient',
  );
});

for (const delivery of ['failed', 'unknown'] as const) {
  withBackends(
    `a comment can be processed after a ${delivery} delivery result`,
    async (harness) => {
      const document = await createDocument(harness, `create-${delivery}`);
      const comment = await createComment(harness, document.id, `comment-${delivery}`);
      await harness.kernel.prepareSend({
        docId: document.id,
        commentIds: [comment.id],
        sessionId: `session-${delivery}`,
        operationId: `send-${delivery}`,
      });
      await harness.kernel.finishSend({
        operationId: `send-${delivery}`,
        status: delivery,
      });
      const proposed = await harness.kernel.proposeWithComment({
        docId: document.id,
        baseVersion: 0,
        from: 0,
        to: 0,
        expected: '',
        replacement: 'Changed ',
        operationId: `propose-${delivery}`,
        commentId: comment.id,
      });
      assert.ok(proposed);

      const reread = await harness.storage.readDocument(document.id);
      assert.ok(reread);
      const processed = reread.comments[0];
      assert.equal(processed?.status, 'processed');
      assert.equal(processed?.send?.status, delivery);
      assert.equal(processed?.processing.status, 'processed');
      assert.deepEqual(processed?.processing.suggestionIds, [proposed.suggestion.id]);
      assert.equal(processed?.send?.sessionId, `session-${delivery}`);
    },
  );
}

withBackends(
  'replaying a resolved send after processing does not downgrade the comment lifecycle',
  async (harness) => {
    const document = await createDocument(harness, 'create-replay');
    const comment = await createComment(harness, document.id, 'comment-replay');
    await harness.kernel.prepareSend({
      docId: document.id,
      commentIds: [comment.id],
      sessionId: 'session-replay',
      operationId: 'send-replay',
    });
    await harness.kernel.finishSend({
      operationId: 'send-replay',
      status: 'unknown',
      error: 'delivery unknown',
    });
    await harness.kernel.proposeWithComment({
      docId: document.id,
      baseVersion: 0,
      from: 0,
      to: 0,
      expected: '',
      replacement: 'Changed ',
      operationId: 'propose-replay',
      commentId: comment.id,
    });
    await harness.kernel.finishSend({
      operationId: 'send-replay',
      status: 'unknown',
      error: 'delivery unknown',
    });

    const reread = await harness.storage.readDocument(document.id);
    assert.equal(reread?.comments[0]?.status, 'processed');
    assert.equal(reread?.comments[0]?.send?.status, 'unknown');
    assert.equal(reread?.comments[0]?.send?.error, 'delivery unknown');
  },
);

withBackends(
  'replaying a resolved batch send preserves partially processed members',
  async (harness) => {
    const document = await createDocument(harness, 'create-partial-replay');
    const processed = await createComment(harness, document.id, 'comment-partial-replay-a', 'A');
    const delivered = await createComment(harness, document.id, 'comment-partial-replay-b', 'B');
    await harness.kernel.prepareSend({
      docId: document.id,
      commentIds: [processed.id, delivered.id],
      sessionId: 'session-partial-replay',
      operationId: 'send-partial-replay',
    });
    await harness.kernel.finishSend({
      operationId: 'send-partial-replay',
      status: 'sent',
    });
    await harness.kernel.proposeWithComment({
      docId: document.id,
      baseVersion: 0,
      from: 0,
      to: 0,
      expected: '',
      replacement: 'Changed ',
      operationId: 'propose-partial-replay',
      commentId: processed.id,
    });
    const before = await harness.storage.readDocument(document.id);
    await harness.kernel.finishSend({
      operationId: 'send-partial-replay',
      status: 'sent',
    });
    const after = await harness.storage.readDocument(document.id);
    assert.deepEqual(after?.comments, before?.comments);
    assert.equal(after?.comments[0]?.status, 'processed');
    assert.equal(after?.comments[0]?.send?.status, 'sent');
    assert.equal(after?.comments[1]?.status, 'sent');
    assert.equal(after?.comments[1]?.send?.status, 'sent');
    assert.equal(after?.comments[0]?.send?.operationId, after?.comments[1]?.send?.operationId);
  },
);

withBackends(
  'invalid document mutations roll back before revision, operation, or change publication',
  async (harness) => {
    const document = await createDocument(harness, 'create-invalid-write');
    await createComment(harness, document.id, 'comment-invalid-write');
    const current = await harness.storage.readDocument(document.id);
    assert.ok(current);
    const before = await harness.snapshot();
    const changes = harness.changes.length;

    await assert.rejects(
      async () =>
        harness.storage.transactDocument(
          document.id,
          current.revision,
          'invalid-document-write',
          { operation: 'invalid-domain-write' },
          (draft: ReviewDocument) => {
            // A legal-looking mutator bug: a send lifecycle without its send state.
            draft.comments[0]!.status = 'sending';
            return { ok: true };
          },
        ),
      { code: 'INVALID_DOMAIN_STATE' },
    );

    assert.equal(await harness.snapshot(), before);
    assert.equal(harness.changes.length, changes);
    assert.deepEqual(await harness.storage.readDocument(document.id), current);

    const retry = await harness.storage.transactDocument(
      document.id,
      current.revision,
      'invalid-document-write',
      { operation: 'valid-write-after-rollback' },
      (draft: ReviewDocument) => {
        draft.title = 'Recovered';
        return { ok: true };
      },
    );
    assert.equal(retry.ok, true);
    assert.equal((await harness.storage.readDocument(document.id))?.title, 'Recovered');
  },
);

withBackends(
  'write validation rejects legacy aliases instead of silently normalizing current data',
  async (harness) => {
    const document = await createDocument(harness, 'create-strict-write');
    await createComment(harness, document.id, 'comment-strict-write');
    const current = await harness.storage.readDocument(document.id);
    assert.ok(current);
    const before = await harness.snapshot();

    for (const [label, mutate] of [
      [
        'legacy text alias',
        (draft: ReviewDocument) => {
          Reflect.set(draft.comments[0]!, 'text', draft.comments[0]!.body);
        },
      ],
      [
        'missing canonical context',
        (draft: ReviewDocument) => {
          Reflect.deleteProperty(draft.comments[0]!, 'contextAfter');
        },
      ],
      [
        'empty canonical parent ID',
        (draft: ReviewDocument) => {
          draft.parentId = '';
        },
      ],
    ] as const) {
      await assert.rejects(
        async () =>
          harness.storage.transactDocument(
            document.id,
            current.revision,
            `rejected-${label}`,
            { operation: label },
            (draft: ReviewDocument) => {
              mutate(draft);
              return { ok: true };
            },
          ),
        { code: 'INVALID_DOMAIN_STATE' },
      );
      assert.equal(await harness.snapshot(), before);
    }
    assert.deepEqual(await harness.storage.readDocument(document.id), current);
  },
);

withBackends(
  'batch send supports partial processing, deletion, retry, replay and reload',
  async (harness) => {
    const document = await createDocument(harness, 'create-partial-sequence');
    const first = await createComment(harness, document.id, 'comment-partial-a', 'First');
    const second = await createComment(harness, document.id, 'comment-partial-b', 'Second');
    const third = await createComment(harness, document.id, 'comment-partial-c', 'Third');
    await harness.kernel.prepareSend({
      docId: document.id,
      commentIds: [first.id, second.id],
      sessionId: 'session-partial-ab',
      operationId: 'send-partial-ab',
    });
    await harness.kernel.finishSend({
      operationId: 'send-partial-ab',
      status: 'failed',
      error: 'first delivery failed',
    });
    await harness.kernel.prepareSend({
      docId: document.id,
      commentIds: [third.id],
      sessionId: 'session-partial-c',
      operationId: 'send-partial-c',
    });
    await harness.kernel.finishSend({
      operationId: 'send-partial-c',
      status: 'failed',
      error: 'third delivery failed',
    });

    const proposalInput = {
      docId: document.id,
      baseVersion: 0,
      from: 0,
      to: 0,
      expected: '',
      replacement: 'Changed ',
      operationId: 'proposal-partial-a',
      commentId: first.id,
    };
    const proposal = await harness.kernel.proposeWithComment(proposalInput);
    assert.deepEqual(await harness.kernel.proposeWithComment(proposalInput), proposal);
    const deletion = await harness.kernel.deleteComment({
      docId: document.id,
      commentId: second.id,
      operationId: 'delete-partial-b',
    });
    assert.deepEqual(
      await harness.kernel.deleteComment({
        docId: document.id,
        commentId: second.id,
        operationId: 'delete-partial-b',
      }),
      deletion,
    );
    await harness.kernel.prepareSend({
      docId: document.id,
      commentIds: [third.id],
      sessionId: 'session-partial-c-retry',
      operationId: 'send-partial-c-retry',
    });
    await harness.kernel.finishSend({ operationId: 'send-partial-c-retry', status: 'sent' });
    await assert.rejects(
      async () =>
        harness.kernel.prepareSend({
          docId: document.id,
          commentIds: [first.id],
          sessionId: 'session-processed',
          operationId: 'send-processed-a',
        }),
      { code: 'COMMENT_NOT_SENDABLE' },
    );

    const after = await harness.storage.readDocument(document.id);
    assert.ok(after);
    assert.deepEqual(
      after.comments.map((item) => item.id),
      [first.id, third.id],
    );
    const processed = after.comments[0]!;
    assert.equal(processed.status, 'processed');
    assert.equal(processed.send?.status, 'failed');
    assert.deepEqual(processed.send?.commentIds, [first.id, second.id]);
    assert.deepEqual(processed.processing.suggestionIds, [proposal.suggestion.id]);
    const retried = after.comments[1]!;
    assert.equal(retried.status, 'sent');
    assert.equal(retried.send?.status, 'sent');
    assert.deepEqual(retried.send?.commentIds, [third.id]);

    const restarted = reopenedKernel(harness);
    try {
      assert.deepEqual(await restarted.kernel.storage.readDocument(document.id), after);
      assert.deepEqual(
        (await restarted.kernel.readReviewDocument(document.id))?.comments.map((item) => item.id),
        [first.id, third.id],
      );
    } finally {
      restarted.close();
    }
  },
);

withBackends(
  'a failed batch can delete one recipient and retry only its surviving member',
  async (harness) => {
    const document = await createDocument(harness, 'create-partial-retry');
    const first = await createComment(harness, document.id, 'comment-retry-a', 'First');
    const second = await createComment(harness, document.id, 'comment-retry-b', 'Second');
    await harness.kernel.prepareSend({
      docId: document.id,
      commentIds: [first.id, second.id],
      sessionId: 'session-partial-retry',
      operationId: 'send-partial-retry',
    });
    await harness.kernel.finishSend({
      operationId: 'send-partial-retry',
      status: 'failed',
      error: 'batch failed',
    });
    await harness.kernel.deleteComment({
      docId: document.id,
      commentId: first.id,
      operationId: 'delete-partial-retry-a',
    });
    const afterDelete = await harness.storage.readDocument(document.id);
    assert.deepEqual(afterDelete?.comments[0]?.send?.commentIds, [first.id, second.id]);
    await harness.kernel.prepareSend({
      docId: document.id,
      commentIds: [second.id],
      sessionId: 'session-partial-retry-new',
      operationId: 'send-partial-retry-b',
    });
    await harness.kernel.finishSend({
      operationId: 'send-partial-retry-b',
      status: 'sent',
    });
    const afterRetry = await harness.storage.readDocument(document.id);
    assert.deepEqual(
      afterRetry?.comments.map((item) => item.id),
      [second.id],
    );
    assert.equal(afterRetry?.comments[0]?.status, 'sent');
    assert.equal(afterRetry?.comments[0]?.send?.status, 'sent');
    assert.deepEqual(afterRetry?.comments[0]?.send?.commentIds, [second.id]);
    assert.equal(afterRetry?.comments[0]?.send?.operationId, 'send-partial-retry-b');
  },
);

withBackends(
  'an interrupted send is recovered after restart and can then be processed',
  async (harness) => {
    const document = await createDocument(harness, 'create-interrupted');
    const comment = await createComment(harness, document.id, 'comment-interrupted');
    await harness.kernel.prepareSend({
      docId: document.id,
      commentIds: [comment.id],
      sessionId: 'session-interrupted',
      operationId: 'send-interrupted',
    });

    const restarted = reopenedKernel(harness);
    try {
      assert.deepEqual(await restarted.kernel.recoverInterruptedSends(), [document.id]);
      const recovered = await restarted.kernel.storage.readDocument(document.id);
      assert.equal(recovered?.comments[0]?.status, 'unknown');
      assert.equal(recovered?.comments[0]?.send?.status, 'unknown');
      assert.equal(recovered?.comments[0]?.send?.error, 'interrupted');

      await restarted.kernel.proposeWithComment({
        docId: document.id,
        baseVersion: 0,
        from: 0,
        to: 0,
        expected: '',
        replacement: 'Changed ',
        operationId: 'proposal-after-recovery',
        commentId: comment.id,
      });
      const processed = await restarted.kernel.storage.readDocument(document.id);
      assert.equal(processed?.comments[0]?.status, 'processed');
      assert.equal(processed?.comments[0]?.send?.status, 'unknown');
      assert.equal(processed?.comments[0]?.send?.error, 'interrupted');
      assert.equal(processed?.comments[0]?.processing.status, 'processed');
    } finally {
      restarted.close();
    }
  },
);

withBackends(
  'accepted and rejected suggestions preserve the comment processing history',
  async (harness) => {
    const document = await harness.kernel.createDocument({
      content: 'hello world',
      baseTreeRevision: 0,
      operationId: 'create-reanchor',
    });
    const comment = await harness.kernel.createComment({
      docId: document.id,
      quote: 'world',
      body: 'Review this word',
      anchor: { from: 6, to: 11, version: 0 },
      operationId: 'comment-reanchor',
    });
    const proposal = await harness.kernel.proposeWithComment({
      docId: document.id,
      baseVersion: 0,
      from: 0,
      to: 0,
      expected: '',
      replacement: 'Say ',
      operationId: 'propose-reanchor',
      commentId: comment.id,
    });
    const accepted = await harness.kernel.decide({
      docId: document.id,
      suggestionId: proposal.suggestion.id,
      decision: 'accept',
      operationId: 'accept-reanchor',
    });
    assert.equal(accepted.status, 'accepted');
    const view = await harness.kernel.readReviewDocument(document.id);
    assert.equal(view?.content, 'Say hello world');
    assert.equal(view?.version, 1);
    const anchored = view?.comments[0];
    assert.equal(anchored?.status, 'processed');
    assert.deepEqual(anchored?.anchor, { from: 6, to: 11, version: 0 });
    assert.deepEqual(anchored?.resolved, { from: 10, to: 15 });
    assert.equal(anchored?.stale, false);

    const rejectedDocument = await harness.kernel.createDocument({
      content: 'hello world',
      baseTreeRevision: (await harness.storage.readTree()).treeRevision,
      operationId: 'create-reject',
    });
    const rejectedComment = await harness.kernel.createComment({
      docId: rejectedDocument.id,
      quote: 'world',
      body: 'Do not change this word',
      anchor: { from: 6, to: 11, version: 0 },
      operationId: 'comment-reject',
    });
    const rejectedProposal = await harness.kernel.proposeWithComment({
      docId: rejectedDocument.id,
      baseVersion: 0,
      from: 6,
      to: 11,
      expected: 'world',
      replacement: 'planet',
      operationId: 'propose-reject',
      commentId: rejectedComment.id,
    });
    const rejected = await harness.kernel.decide({
      docId: rejectedDocument.id,
      suggestionId: rejectedProposal.suggestion.id,
      decision: 'reject',
      operationId: 'reject-suggestion',
    });
    assert.equal(rejected.status, 'rejected');
    const rejectedStored = await harness.storage.readDocument(rejectedDocument.id);
    assert.equal(rejectedStored?.content, 'hello world');
    assert.equal(rejectedStored?.version, 0);
    assert.equal(rejectedStored?.comments[0]?.status, 'processed');
    assert.equal(rejectedStored?.suggestions[0]?.status, 'rejected');
    assert.deepEqual(rejectedStored?.comments[0]?.processing.suggestionIds, [
      rejectedProposal.suggestion.id,
    ]);
  },
);

withBackends(
  'invalid tree mutations roll back and leave the same operation available for a valid retry',
  async (harness) => {
    const document = await createDocument(harness, 'create-tree-invalid');
    await createComment(harness, document.id, 'comment-tree-invalid');
    const beforeTree = await harness.storage.readTree();
    const before = await harness.snapshot();
    const changes = harness.changes.length;
    const operationId = 'invalid-tree-write';

    await assert.rejects(
      async () =>
        harness.storage.transactTree(
          beforeTree.treeRevision,
          operationId,
          { operation: 'invalid-tree-write' },
          (tree) => {
            Reflect.set(tree.documents[0]!.comments[0]!.processing, 'status', 'processed');
            return { ok: true };
          },
        ),
      { code: 'INVALID_DOMAIN_STATE' },
    );
    assert.equal(await harness.snapshot(), before);
    assert.equal(harness.changes.length, changes);
    assert.deepEqual(await harness.storage.readTree(), beforeTree);

    const retry = await harness.storage.transactTree(
      beforeTree.treeRevision,
      operationId,
      { operation: 'valid-tree-write-after-rollback' },
      (tree) => {
        tree.documents[0]!.title = 'Tree recovered';
        return { ok: true };
      },
    );
    assert.equal(retry.ok, true);
    assert.equal((await harness.storage.readTree()).documents[0]?.title, 'Tree recovered');
  },
);

withBackends('invalid tree node mutations are rejected before persistence', async (harness) => {
  const document = await createDocument(harness, 'create-node-invalid');
  const beforeTree = await harness.storage.readTree();
  const before = await harness.snapshot();
  await assert.rejects(
    async () =>
      harness.storage.transactTree(
        beforeTree.treeRevision,
        'invalid-node-write',
        { operation: 'invalid-node-write' },
        (tree) => {
          const node = tree.nodes[0] as ReviewTreeNode & { parentId?: string | null };
          node.parentId = 'missing-parent';
          return { ok: true };
        },
      ),
    { code: 'INVALID_DOMAIN_STATE' },
  );
  assert.equal(await harness.snapshot(), before);
  assert.deepEqual(await harness.storage.readTree(), beforeTree);
  assert.equal((await harness.storage.readDocument(document.id))?.id, document.id);
});

withBackends(
  'a document revision increment beyond the safe integer boundary rolls back atomically',
  async (harness) => {
    const document = await createDocument(harness, 'create-revision-boundary');
    const initial = await harness.storage.readDocument(document.id);
    assert.ok(initial);
    const boundary = await harness.storage.transactDocument(
      document.id,
      initial.revision,
      'seed-revision-boundary',
      { operation: 'seed-revision-boundary' },
      (draft: ReviewDocument) => {
        draft.revision = Number.MAX_SAFE_INTEGER - 1;
        return { ok: true };
      },
    );
    assert.equal((boundary as { revision?: number }).revision, Number.MAX_SAFE_INTEGER);
    const atBoundary = await harness.storage.readDocument(document.id);
    assert.equal(atBoundary?.revision, Number.MAX_SAFE_INTEGER);
    const before = await harness.snapshot();
    const changes = harness.changes.length;

    await assert.rejects(
      async () =>
        harness.storage.transactDocument(
          document.id,
          atBoundary!.revision,
          'overflow-document-revision',
          { operation: 'overflow-document-revision' },
          (draft: ReviewDocument) => {
            draft.title = 'must not persist';
            return { ok: true };
          },
        ),
      { code: 'INVALID_DOMAIN_STATE' },
    );
    assert.equal(await harness.snapshot(), before);
    assert.equal(harness.changes.length, changes);
    assert.deepEqual(await harness.storage.readDocument(document.id), atBoundary);
  },
);

withBackends(
  'a tree revision increment beyond the safe integer boundary rolls back atomically',
  async (harness) => {
    const document = await createDocument(harness, 'create-tree-revision-boundary');
    await seedStoredTreeRevision(harness, Number.MAX_SAFE_INTEGER - 1);
    const beforeBoundary = await harness.storage.readTree();
    const boundary = await harness.storage.transactTree(
      beforeBoundary.treeRevision,
      'advance-tree-to-revision-boundary',
      { operation: 'advance-tree-to-revision-boundary' },
      (tree) => {
        tree.documents[0]!.title = 'at boundary';
        return { ok: true };
      },
    );
    assert.equal((boundary as { treeRevision?: number }).treeRevision, Number.MAX_SAFE_INTEGER);
    const atBoundary = await harness.storage.readTree();
    assert.equal(atBoundary.treeRevision, Number.MAX_SAFE_INTEGER);
    const documentAtBoundary = await harness.storage.readDocument(document.id);
    assert.equal(documentAtBoundary?.title, 'at boundary');
    const before = await harness.snapshot();
    const changes = harness.changes.length;

    await assert.rejects(
      async () =>
        harness.storage.transactTree(
          atBoundary.treeRevision,
          'overflow-tree-revision',
          { operation: 'overflow-tree-revision' },
          (tree) => {
            tree.documents[0]!.title = 'must not persist';
            return { ok: true };
          },
        ),
      { code: 'INVALID_DOMAIN_STATE' },
    );
    assert.equal(await harness.snapshot(), before);
    assert.equal(harness.changes.length, changes);
    assert.deepEqual(await harness.storage.readTree(), atBoundary);
    assert.deepEqual(await harness.storage.readDocument(document.id), documentAtBoundary);
  },
);

withBackends(
  'canonical explicit empty context and omitted optional fields survive write, read and reopen',
  async (harness) => {
    const document = await createDocument(harness, 'create-roundtrip-optional');
    await createComment(harness, document.id, 'comment-roundtrip-optional');
    const before = await harness.storage.readDocument(document.id);
    assert.ok(before);
    assert.equal(before.comments[0]?.contextAfter, 'def');

    const written = await harness.storage.transactDocument(
      document.id,
      before.revision,
      'roundtrip-optional-write',
      { operation: 'roundtrip-optional-write' },
      (draft: ReviewDocument) => {
        draft.title = '';
        draft.comments[0]!.contextBefore = '';
        draft.comments[0]!.contextAfter = '';
        draft.comments[0]!.createdAt = null;
        delete draft.parentId;
        delete draft.sortOrder;
        delete draft.createdAt;
        delete draft.updatedAt;
        return { ok: true };
      },
    );
    assert.equal((written as { revision?: number }).revision, before.revision! + 1);
    const afterWrite = await harness.storage.readDocument(document.id);
    assert.ok(afterWrite);
    assert.equal(afterWrite.title, '');
    assert.equal(afterWrite.parentId, null);
    assert.equal(afterWrite.sortOrder, 0);
    assert.equal(afterWrite.createdAt, null);
    assert.equal(afterWrite.updatedAt, null);
    assert.equal(afterWrite.comments[0]?.createdAt, null);
    assert.equal(afterWrite.comments[0]?.contextBefore, '');
    assert.equal(afterWrite.comments[0]?.contextAfter, '');
    assert.deepEqual(afterWrite.comments[0]?.anchor, before.comments[0]?.anchor);
    assert.deepEqual(await harness.storage.readDocument(document.id), afterWrite);

    const restarted = reopenedKernel(harness);
    try {
      assert.deepEqual(await restarted.kernel.storage.readDocument(document.id), afterWrite);
      await restarted.kernel.storage.transactDocument(
        document.id,
        afterWrite.revision,
        'roundtrip-optional-rewrite',
        { operation: 'roundtrip-optional-rewrite' },
        () => undefined,
      );
      const rewritten = await restarted.kernel.storage.readDocument(document.id);
      assert.equal(rewritten?.revision, afterWrite.revision! + 1);
      assert.equal(rewritten?.title, afterWrite.title);
      assert.equal(rewritten?.parentId, afterWrite.parentId);
      assert.equal(rewritten?.sortOrder, afterWrite.sortOrder);
      assert.equal(rewritten?.createdAt, afterWrite.createdAt);
      assert.equal(rewritten?.updatedAt, afterWrite.updatedAt);
      assert.deepEqual(rewritten?.comments, afterWrite.comments);
      assert.deepEqual(rewritten?.suggestions, afterWrite.suggestions);
    } finally {
      restarted.close();
    }
  },
);
