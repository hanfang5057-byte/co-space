import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ReviewDocument } from '../packages/review-core/index.ts';
import { decodeReviewDocument, ReviewKernel } from '../packages/review-core/index.ts';
import { IndexedDbReviewStorage } from '../packages/storage-indexeddb/index.ts';
import {
  canonical,
  canonicalFolder,
  decodeStoredReviewDocument,
} from '../packages/storage-indexeddb/records.ts';
import { SqliteReviewStorage } from '../packages/storage-sqlite/src/review-storage.ts';
import { decodeKernelState, readPayload } from '../packages/storage-sqlite/src/kernel-records.ts';
import { createHarness, seedUnreadableDocument, withBackends } from './support/storage.ts';
import type { StorageHarness } from './support/storage.ts';

const NOW = '2026-01-01T00:00:00.000Z';

/**
 * Seed a raw document through the backend-specific container shape.
 *
 * The inner ReviewDocument fields stay identical; only IndexedDB's historical
 * top-level `body` column is constructed here. Domain parsing is still done by
 * the one shared decoder under test.
 */
async function seedDocument(harness: StorageHarness, value: unknown): Promise<void> {
  if (!harness.factory) {
    await seedUnreadableDocument(harness, value as Record<string, unknown>);
    return;
  }
  // Opening the adapter creates the browser object stores. Raw fixtures are
  // then inserted through the same store names production uses.
  await harness.storage.readDocument('seed-database');
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
  const { content, ...rest } = value as Record<string, unknown>;
  await seedUnreadableDocument(harness, { ...rest, body: content });
}

function canonicalLegacyDocument(): ReviewDocument {
  return {
    id: 'legacy-doc',
    title: 'Legacy document',
    content: 'abcdef',
    version: 0,
    revision: 0,
    suggestions: [],
    comments: [
      {
        id: 'legacy-comment',
        docId: 'legacy-doc',
        quote: 'abc',
        body: 'Keep this user text',
        status: 'pending',
        anchor: { from: 0, to: 3, version: 0 },
        contextBefore: '',
        contextAfter: 'def',
        processing: {
          status: 'pending',
          suggestionIds: [],
          reason: null,
          operationId: null,
          updatedAt: null,
        },
        createdAt: null,
      },
    ],
    parentId: null,
    sortOrder: 0,
    createdAt: null,
    updatedAt: null,
  };
}

function asLegacyRow(document: ReviewDocument): Record<string, unknown> {
  const comment = document.comments[0]!;
  return {
    ...document,
    comments: [
      {
        id: comment.id,
        quote: comment.quote,
        text: comment.body,
        status: comment.status,
        from: comment.anchor.from,
        to: comment.anchor.to,
        docVersion: comment.anchor.version,
        context_before: comment.contextBefore,
        context_after: comment.contextAfter,
        suggestionIds: comment.processing.suggestionIds,
        processing: {
          status: comment.processing.status,
          suggestions: [],
          reason: comment.processing.reason,
          operationId: comment.processing.operationId,
          updatedAt: comment.processing.updatedAt,
        },
        createdAt: comment.createdAt,
      },
    ],
  };
}

test('SQLite and IndexedDB expose the same canonical state for one review sequence', async () => {
  async function run(name: 'SQLite' | 'IndexedDB') {
    const { harness, dispose } = createHarness(name);
    let sequence = 0;
    const kernel = new ReviewKernel(harness.storage, {
      createId: () => `fixed-${++sequence}`,
      now: () => NOW,
    });
    try {
      const created = await kernel.createDocument({
        content: 'abcdef',
        baseTreeRevision: 0,
        operationId: 'create-1',
      });
      const comment = await kernel.createComment({
        docId: created.id,
        quote: 'abc',
        body: 'Please revise',
        anchor: { from: 0, to: 3, version: 0 },
        operationId: 'comment-1',
      });
      await kernel.prepareSend({
        docId: created.id,
        commentIds: [comment.id],
        sessionId: 'session-1',
        operationId: 'send-1',
      });
      await kernel.finishSend({ operationId: 'send-1', status: 'sent' });
      const proposal = await kernel.proposeWithComment({
        docId: created.id,
        baseVersion: 0,
        from: 0,
        to: 0,
        expected: '',
        replacement: 'Changed ',
        operationId: 'propose-1',
        commentId: comment.id,
      });
      assert.ok(proposal);
      const stored = await harness.storage.readDocument(created.id);
      const tree = await harness.storage.readTree();
      const comments = await kernel.readReviewDocument(created.id);
      return { stored, tree, view: comments };
    } finally {
      harness.close();
      dispose();
    }
  }

  const sqlite = await run('SQLite');
  const indexedDb = await run('IndexedDB');
  assert.deepEqual(indexedDb, sqlite);
  assert.equal(sqlite.stored?.comments[0]?.send?.status, 'sent');
  assert.equal(sqlite.stored?.comments[0]?.send?.sessionId, 'session-1');
  assert.equal(sqlite.stored?.comments[0]?.processing.status, 'processed');
  assert.deepEqual(sqlite.stored?.comments[0]?.processing.suggestionIds, [
    sqlite.stored?.suggestions[0]?.id,
  ]);
  assert.equal(sqlite.view?.comments[0]?.text, 'Please revise');
  assert.equal(sqlite.view?.comments[0]?.requestId, 'send-1');
  assert.deepEqual(sqlite.view?.comments[0]?.suggestionIds, [sqlite.stored?.suggestions[0]?.id]);
  assert.equal(sqlite.view?.comments[0]?.send?.status, 'sent');
});

withBackends(
  'shared domain decoder accepts and normalizes the same legacy row',
  async (harness) => {
    const canonical = canonicalLegacyDocument();
    await seedDocument(harness, asLegacyRow(canonical));

    const first = await harness.storage.readDocument(canonical.id);
    const second = await harness.storage.readDocument(canonical.id);
    assert.ok(first);
    assert.deepEqual(second, first);
    assert.deepEqual(first, canonical);
    assert.equal(first.comments[0]?.body, 'Keep this user text');
    assert.equal('text' in first.comments[0]!, false);
    assert.equal('from' in first.comments[0]!, false);
    assert.equal('context_before' in first.comments[0]!, false);

    const before = await harness.snapshot();
    const result = await harness.storage.transactDocument(
      canonical.id,
      0,
      'normalize-legacy',
      { operation: 'normalize-legacy' },
      (document) => {
        assert.deepEqual(document, canonical);
        return { normalized: true };
      },
    );
    assert.deepEqual(result, {
      normalized: true,
      revision: 1,
    });
    assert.notEqual(await harness.snapshot(), before);
    const normalized = await harness.storage.readDocument(canonical.id);
    assert.ok(normalized);
    assert.equal(normalized.revision, 1);
    assert.deepEqual(normalized.comments, canonical.comments);
    assert.deepEqual(normalized.suggestions, canonical.suggestions);
    assert.equal(normalized.content, canonical.content);
    assert.equal(
      JSON.stringify(await harness.storage.readDocument(canonical.id)),
      JSON.stringify(normalized),
    );
  },
);

const invalidCommentMutations: Array<[string, (comment: Record<string, unknown>) => void]> = [
  ['comment docId belongs to another document', (comment) => (comment.docId = 'another-doc')],
  ['conflicting body and text', (comment) => (comment.text = 'Different user text')],
  ['invalid nested anchor', (comment) => (comment.anchor = { from: 0, to: 3 })],
  [
    'invalid suggestionIds type',
    (comment) => {
      const processing = comment.processing as Record<string, unknown>;
      processing.suggestionIds = 'not-an-array';
    },
  ],
  [
    'sending state without its session',
    (comment) => {
      const send = {
        status: 'sending',
        operationId: 'send-invalid',
        commentIds: [comment.id],
        comments: [
          {
            id: comment.id,
            docId: comment.docId,
            quote: comment.quote,
            body: comment.body,
            anchor: comment.anchor,
            stale: false,
          },
        ],
      };
      comment.status = 'sending';
      comment.send = send;
    },
  ],
];

for (const [label, mutate] of invalidCommentMutations) {
  withBackends(`both adapters reject ${label}`, async (harness) => {
    const kernel = new ReviewKernel(harness.storage, {
      createId: (() => {
        let next = 0;
        return () => `invalid-${++next}`;
      })(),
      now: () => NOW,
    });
    const created = await kernel.createDocument({
      content: 'abcdef',
      baseTreeRevision: 0,
      operationId: `create-invalid-${label}`,
    });
    await kernel.createComment({
      docId: created.id,
      quote: 'abc',
      body: 'Please revise',
      anchor: { from: 0, to: 3, version: 0 },
      operationId: `comment-invalid-${label}`,
    });
    const base = await harness.storage.readDocument(created.id);
    assert.ok(base);
    const invalid = structuredClone(base) as unknown as Record<string, unknown>;
    const comments = invalid.comments as Array<Record<string, unknown>>;
    mutate(comments[0]!);
    invalid.id = 'invalid-document';
    await seedDocument(harness, invalid);
    const before = await harness.snapshot();

    await assert.rejects(async () => harness.storage.readDocument('invalid-document'), {
      code: 'UNSUPPORTED_SCHEMA',
    });
    await assert.rejects(async () => harness.storage.listDocuments(), {
      code: 'UNSUPPORTED_SCHEMA',
    });
    assert.equal(await harness.snapshot(), before);
    assert.equal((await harness.storage.readDocument(created.id))?.id, created.id);
  });
}

test('a canonical review round-trip survives reopening both storage backends', async () => {
  const sqliteDir = await mkdtemp(path.join(tmpdir(), 'cospace-domain-reopen-'));
  const sqlitePath = path.join(sqliteDir, 'review.sqlite');
  let sqlite: SqliteReviewStorage | null = null;
  try {
    sqlite = new SqliteReviewStorage(sqlitePath, { initialState: null });
    const first = new ReviewKernel(sqlite, {
      createId: () => 'domain-doc',
      now: () => NOW,
    });
    await first.createDocument({
      content: 'abcdef',
      baseTreeRevision: 0,
      operationId: 'create-reopen',
    });
    await first.createComment({
      docId: 'domain-doc',
      quote: 'abc',
      body: 'Reopen text',
      anchor: { from: 0, to: 3, version: 0 },
      operationId: 'comment-reopen',
    });
    sqlite.close();
    sqlite = null;
    const reopened = new SqliteReviewStorage(sqlitePath);
    const document = await reopened.readDocument('domain-doc');
    assert.equal(document?.comments[0]?.body, 'Reopen text');
    assert.equal(document?.comments[0]?.anchor.version, 0);
    reopened.close();
  } finally {
    sqlite?.close();
    await rm(sqliteDir, { recursive: true, force: true });
  }

  const factory = new (await import('fake-indexeddb')).IDBFactory();
  const first = new IndexedDbReviewStorage({ indexedDB: factory });
  const kernel = new ReviewKernel(first, {
    createId: () => 'domain-doc',
    now: () => NOW,
  });
  await kernel.createDocument({
    content: 'abcdef',
    baseTreeRevision: 0,
    operationId: 'create-reopen',
  });
  await kernel.createComment({
    docId: 'domain-doc',
    quote: 'abc',
    body: 'Reopen text',
    anchor: { from: 0, to: 3, version: 0 },
    operationId: 'comment-reopen',
  });
  const reopened = new IndexedDbReviewStorage({ indexedDB: factory });
  const document = await reopened.readDocument('domain-doc');
  assert.equal(document?.comments[0]?.body, 'Reopen text');
  assert.equal(document?.comments[0]?.anchor.version, 0);
});

test('storage-only decoders reject invalid envelopes without touching domain parsing', () => {
  for (const invalid of [
    null,
    { storageVersion: 2, documents: [], nodes: [], treeRevision: 0, instructions: {} },
    { storageVersion: 1, documents: null, nodes: [], treeRevision: 0, instructions: {} },
    { storageVersion: 1, documents: [], nodes: null, treeRevision: 0, instructions: {} },
    { storageVersion: 1, documents: [], nodes: [], treeRevision: -1, instructions: {} },
    { storageVersion: 1, documents: [], nodes: [], treeRevision: 0, instructions: [] },
  ]) {
    assert.throws(() => decodeKernelState(invalid), { code: 'UNSUPPORTED_SCHEMA' });
  }
  assert.deepEqual(
    decodeKernelState({
      storageVersion: 1,
      documents: [],
      nodes: [],
      treeRevision: 0,
      instructions: {},
    }),
    { storageVersion: 1, documents: [], nodes: [], treeRevision: 0, instructions: {} },
  );
  assert.throws(() => readPayload(undefined, () => null), { code: 'UNSUPPORTED_SCHEMA' });
  assert.throws(() => readPayload('{', () => null), { code: 'UNSUPPORTED_SCHEMA' });
  assert.throws(() => readPayload('{}', (value) => decodeReviewDocument(value)), {
    code: 'UNSUPPORTED_SCHEMA',
  });
  assert.deepEqual(
    readPayload('{"ok":true}', (value) => value),
    readPayload('{"ok":true}', (value) => value),
  );
});

test('IndexedDB container mapping rejects conflicting aliases and preserves sentinel failures', () => {
  const canonicalDocument = canonicalLegacyDocument();
  assert.equal(canonical(null), null);
  assert.deepEqual(
    decodeStoredReviewDocument({
      ...canonicalDocument,
      content: canonicalDocument.content,
      body: canonicalDocument.content,
    }),
    canonicalDocument,
  );
  assert.deepEqual(decodeStoredReviewDocument(canonicalDocument), canonicalDocument);
  assert.throws(
    () =>
      decodeStoredReviewDocument({
        ...canonicalDocument,
        body: 'different',
      }),
    { code: 'UNSUPPORTED_SCHEMA', path: 'document.body' },
  );
  const hostile = {
    get body(): string {
      throw new Error('provider failure');
    },
  };
  assert.throws(() => canonical(hostile), /provider failure/u);
  assert.equal(canonicalFolder(null), null);
  assert.equal(canonicalFolder({ id: 'folder', name: 4, parentId: null }), null);
  assert.deepEqual(canonicalFolder({ id: 'folder', name: 'Folder' }), {
    id: 'folder',
    kind: 'folder',
    name: 'Folder',
    parentId: null,
    sortOrder: 0,
    createdAt: '',
    updatedAt: '',
  });
});
