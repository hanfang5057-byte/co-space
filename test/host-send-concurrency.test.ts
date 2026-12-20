import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { IDBFactory } from 'fake-indexeddb';
import { ReviewKernel } from '../packages/review-core/index.ts';
import { createHostApi } from '../packages/host-api/src/index.ts';
import { IndexedDbReviewStorage } from '../packages/storage-indexeddb/index.ts';
import { SqliteReviewStorage } from '../packages/storage-sqlite/src/review-storage.ts';

interface Fixture {
  docId: string;
  commentId: string;
}

async function fixture(kernel: ReviewKernel): Promise<Fixture> {
  const tree = await kernel.readTree();
  const document = await kernel.createDocument({
    content: 'hello world',
    baseTreeRevision: tree.treeRevision,
    operationId: 'seed-document',
  });
  const comment = await kernel.createComment({
    docId: document.id,
    quote: 'world',
    body: 'please revise',
    anchor: { from: 6, to: 11, version: 0 },
    operationId: 'seed-comment',
  });
  return { docId: document.id, commentId: comment.id };
}

async function revision(kernel: ReviewKernel, docId: string) {
  const document = await kernel.readDocument(docId);
  assert.ok(document && typeof document.revision === 'number');
  return document.revision;
}

function withFileStorage() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-send-race-'));
  const databasePath = path.join(directory, 'review.sqlite');
  return { directory, databasePath };
}

test('two concurrent sends of one operation prompt the host once', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-send-race-'));
  const storage = new SqliteReviewStorage(path.join(directory, 'review.sqlite'));
  try {
    const kernel = new ReviewKernel(storage);
    const { docId, commentId } = await fixture(kernel);
    const prompts: Array<{
      sessionId: string;
      content: Array<{ type: string; text: string }>;
    }> = [];
    const api = createHostApi({
      kernel,
      prompt: async (request) => {
        prompts.push(request);
        return { accepted: true };
      },
    });
    const before = (await kernel.readDocument(docId))?.revision ?? 0;
    const send = () =>
      api.dispatch('sendComments', {
        docId,
        commentIds: [commentId],
        sessionId: 'session',
        operationId: 'send-concurrent',
      });
    const [first, second] = await Promise.all([send(), send()]);
    assert.equal(first.status, 'sent');
    assert.equal(second.status, 'sent');
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0]?.sessionId, 'session');
    const promptText = prompts[0]?.content[0]?.text ?? '';
    assert.ok(promptText.includes(`space:${encodeURIComponent(docId)}`));
    assert.ok(promptText.includes(commentId));
    const document = await kernel.readDocument(docId);
    assert.equal(document?.comments[0]?.status, 'sent');
    // Prepare and finish are the only writes: the second call replays instead of
    // running them again.
    assert.equal((document?.revision ?? 0) - before, 2);
  } finally {
    storage.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a sequential retry reuses the recorded send without prompting', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-send-retry-'));
  const storage = new SqliteReviewStorage(path.join(directory, 'review.sqlite'));
  try {
    const kernel = new ReviewKernel(storage);
    const { docId, commentId } = await fixture(kernel);
    let prompts = 0;
    const api = createHostApi({
      kernel,
      prompt: async () => {
        prompts += 1;
        return { accepted: true };
      },
    });
    const send = () =>
      api.dispatch('sendComments', {
        docId,
        commentIds: [commentId],
        sessionId: 'session',
        operationId: 'send-retry',
      });
    assert.equal((await send()).status, 'sent');
    const settled = (await kernel.readDocument(docId))?.revision ?? 0;
    assert.equal((await send()).status, 'sent');
    assert.equal(prompts, 1);
    assert.equal((await kernel.readDocument(docId))?.revision, settled);
  } finally {
    storage.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the persisted send result no longer carries an eligibility flag', async () => {
  const { directory, databasePath } = withFileStorage();
  const storage = new SqliteReviewStorage(databasePath);
  try {
    const kernel = new ReviewKernel(storage);
    const { docId, commentId } = await fixture(kernel);
    const api = createHostApi({ kernel, prompt: async () => ({ accepted: true }) });
    await api.dispatch('sendComments', {
      docId,
      commentIds: [commentId],
      sessionId: 'session',
      operationId: 'send-recorded',
    });
    const db = new DatabaseSync(databasePath);
    try {
      const row = db
        .prepare('SELECT result FROM review_kernel_operations WHERE id=?')
        .get('send-recorded') as { result: string } | undefined;
      assert.ok(row);
      const result = JSON.parse(row.result) as {
        cospaceDocumentId: string;
        value: { requestId: string };
      };
      assert.equal(result.cospaceDocumentId, docId);
      assert.equal(result.value.requestId, 'send-recorded');
      assert.equal(Object.hasOwn(result.value, 'replay'), false);
    } finally {
      db.close();
    }
  } finally {
    storage.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the transaction, not a pre-read, decides who may prompt', async () => {
  for (const backend of ['SQLite', 'IndexedDB'] as const) {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-send-outcome-'));
    const storage =
      backend === 'SQLite'
        ? new SqliteReviewStorage(path.join(directory, 'review.sqlite'))
        : new IndexedDbReviewStorage({ indexedDB: new IDBFactory() });
    try {
      const kernel = new ReviewKernel(storage);
      const { docId, commentId } = await fixture(kernel);
      const input = {
        docId,
        commentIds: [commentId],
        sessionId: 'session',
        operationId: 'send-outcome',
      };
      const before = await revision(kernel, docId);
      const results = await Promise.all([kernel.prepareSend(input), kernel.prepareSend(input)]);
      // Promise.all preserves input order, but either transaction can commit first.
      assert.deepEqual(
        results.map(({ replay }) => replay).sort(),
        [false, true],
        `${backend} must grant exactly one caller permission to prompt`,
      );
      assert.equal((await kernel.prepareSend(input)).replay, true);
      assert.equal(await revision(kernel, docId), before + 1);
    } finally {
      if (storage instanceof SqliteReviewStorage) storage.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test('a prepare overtaken after its pre-read replays the winning transaction', async (t) => {
  const storage = new IndexedDbReviewStorage({ indexedDB: new IDBFactory() });
  const kernel = new ReviewKernel(storage);
  const { docId, commentId } = await fixture(kernel);
  const input = { docId, commentIds: [commentId], sessionId: 'session', operationId: 'overtaken' };
  const before = await revision(kernel, docId);
  const delayed = new ReviewKernel(storage);
  const read = delayed.findSend.bind(delayed);
  t.mock.method(delayed, 'findSend', async (id: string) => {
    const snapshot = await read(id);
    assert.ok(!snapshot);
    assert.equal((await kernel.prepareSend(input)).replay, false);
    return snapshot;
  });

  assert.equal((await delayed.prepareSend(input)).replay, true);
  assert.equal(await revision(kernel, docId), before + 1);
});

test('an unknown send can be retried explicitly with a new operation ID', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-send-unknown-'));
  const storage = new SqliteReviewStorage(path.join(directory, 'review.sqlite'));
  try {
    const kernel = new ReviewKernel(storage);
    const { docId, commentId } = await fixture(kernel);
    const failing = createHostApi({
      kernel,
      prompt: async () => {
        throw new Error('host down');
      },
    });
    const first = await failing.dispatch('sendComments', {
      docId,
      commentIds: [commentId],
      sessionId: 'session',
      operationId: 'send-unknown',
    });
    assert.equal(first.status, 'unknown');
    assert.equal((await kernel.readDocument(docId))?.comments[0]?.status, 'unknown');

    let prompts = 0;
    const working = createHostApi({
      kernel,
      prompt: async () => {
        prompts += 1;
        return { accepted: true };
      },
    });
    const retried = await working.dispatch('sendComments', {
      docId,
      commentIds: [commentId],
      sessionId: 'session',
      operationId: 'send-unknown-retry',
    });
    assert.equal(retried.status, 'sent');
    assert.equal(prompts, 1);
    assert.equal((await kernel.readDocument(docId))?.comments[0]?.status, 'sent');
  } finally {
    storage.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a send interrupted before its result stays unknown and never re-prompts', async () => {
  const { directory, databasePath } = withFileStorage();
  const storage = new SqliteReviewStorage(databasePath);
  const kernel = new ReviewKernel(storage);
  const { docId, commentId } = await fixture(kernel);
  await kernel.prepareSend({
    docId,
    commentIds: [commentId],
    sessionId: 'session',
    operationId: 'send-interrupted',
  });
  storage.close();

  const reopened = new SqliteReviewStorage(databasePath);
  try {
    const restarted = new ReviewKernel(reopened);
    await restarted.recoverInterruptedSends();
    let prompts = 0;
    const api = createHostApi({
      kernel: restarted,
      prompt: async () => {
        prompts += 1;
        return { accepted: true };
      },
    });
    const result = await api.dispatch('sendComments', {
      docId,
      commentIds: [commentId],
      sessionId: 'session',
      operationId: 'send-interrupted',
    });
    assert.equal(result.status, 'unknown');
    assert.equal(prompts, 0);
  } finally {
    reopened.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
