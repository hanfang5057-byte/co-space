import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SpaceService } from '../packages/storage-sqlite/src/space-service.ts';
import { SqliteReviewStorage } from '../packages/storage-sqlite/src/review-storage.ts';
import { readDataState } from '../packages/storage-sqlite/src/data-state.ts';
import { ReviewKernel } from '../packages/review-core/index.ts';

const legacyProfile = () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'cospace-autoupgrade-'));
  const space = new SpaceService(home);
  const created = space.createDocument({
    id: 'legacy-doc',
    title: 'Legacy document',
    operationId: 'legacy-create',
  });
  const suggestion = space.propose({
    docId: created.id,
    baseVersion: 0,
    from: 2,
    to: 8,
    expected: 'Legacy',
    replacement: 'Migrated',
    operationId: 'legacy-proposal',
  });
  const comment = space.createComment({
    docId: created.id,
    quote: 'document',
    body: 'Please revise',
    anchor: { from: 9, to: 17, version: 0 },
  });
  space.close();
  return { home, created, suggestion, comment };
};

test('opening a profile from the previous layout converts it instead of failing', () => {
  const { home, created, suggestion, comment } = legacyProfile();
  let storage: SqliteReviewStorage | undefined;
  try {
    // The feature under test is that this constructor no longer refuses: an
    // upgrade must not turn existing documents into a dead end.
    storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'));
    const kernel = new ReviewKernel(storage, { createId: () => 'new-id' });
    const document = kernel.readDocument(created.id);
    assert.ok(document, 'the converted profile serves its documents');
    assert.equal(document.suggestions[0]?.id, suggestion.suggestion.id);
    assert.equal(document.comments[0]?.id, comment.id);
    assert.ok(
      readdirSync(home).some((name) => name.endsWith('.bak')),
      'the pre-conversion database is retained next to the profile',
    );
    assert.equal(
      (storage.db.prepare('SELECT COUNT(*) AS n FROM review_documents').get() as { n: number }).n,
      1,
      'source rows stay readable for recovery',
    );
  } finally {
    storage?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a converted profile reopens without converting again', () => {
  const { home } = legacyProfile();
  let storage: SqliteReviewStorage | undefined;
  try {
    storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'));
    storage.close();
    const backups = readdirSync(home).filter((name) => name.endsWith('.bak'));
    assert.equal(backups.length, 1);

    storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'));
    assert.deepEqual(
      readdirSync(home).filter((name) => name.endsWith('.bak')),
      backups,
      'a second open must not copy the database again',
    );
  } finally {
    storage?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('invalid legacy rows abort before writing and keep the source intact', () => {
  const { home, created, comment } = legacyProfile();
  const database = path.join(home, 'review.sqlite');
  const raw = new DatabaseSync(database);
  raw
    .prepare(
      'INSERT INTO space_comment_results(comment_id,doc_id,suggestion_ids,operation_id,updated_at) VALUES(?,?,?,?,?)',
    )
    .run(comment.id, created.id, 'not-json', 'op-corrupt', '2026-01-01T00:00:00.000Z');
  raw.close();
  const before = statSync(database).size;
  try {
    assert.throws(
      () => new SqliteReviewStorage(database),
      (error: unknown) =>
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'DATA_MIGRATION_INVALID',
    );
    const check = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal(
        check
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_kernel_state'")
          .get(),
        undefined,
        'a failed conversion writes no state row',
      );
      assert.equal(
        (check.prepare('SELECT COUNT(*) AS n FROM review_documents').get() as { n: number }).n,
        1,
        'a failed conversion leaves the source rows untouched',
      );
    } finally {
      check.close();
    }
    assert.ok(statSync(database).size >= before);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a brand-new profile still opens without a legacy conversion', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'cospace-fresh-'));
  let storage: SqliteReviewStorage | undefined;
  try {
    storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'));
    const kernel = new ReviewKernel(storage, { createId: () => 'id-1' });
    const created = kernel.createDocument({
      title: 'Fresh',
      baseTreeRevision: 0,
      operationId: 'op-fresh',
    });
    assert.equal(kernel.readDocument(created.id)?.title, 'Fresh');
    assert.deepEqual(
      readdirSync(home).filter((name) => name.endsWith('.bak')),
      [],
      'nothing is backed up when there was nothing to convert',
    );
  } finally {
    storage?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('the shared reader reports the same state the open path acts on', () => {
  const { home } = legacyProfile();
  const database = path.join(home, 'review.sqlite');
  try {
    assert.deepEqual(readDataState(path.join(home, 'absent.sqlite')), {
      layout: 0,
      representation: 'empty',
      documents: 0,
      needsConversion: false,
    });
    const before = readDataState(database);
    assert.equal(before.representation, 'normalized');
    assert.equal(before.needsConversion, true);
    assert.equal(before.documents, 1);

    let storage: SqliteReviewStorage | undefined;
    try {
      storage = new SqliteReviewStorage(database);
      const after = readDataState(database);
      assert.equal(after.representation, 'kernel');
      assert.equal(after.needsConversion, false);
      assert.equal(after.documents, 1);
    } finally {
      storage?.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('every stored representation opens into the current one', async () => {
  const { DATA_REPRESENTATIONS, readDataState: read } =
    await import('../packages/storage-sqlite/src/data-state.ts');
  // A fixture per representation: a new member of the union fails to compile
  // until it has one, so the open path cannot silently forget a state.
  const fixtures: Record<(typeof DATA_REPRESENTATIONS)[number], () => string> = {
    kernel: () => {
      const { home } = legacyProfile();
      const storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'));
      storage.close();
      return home;
    },
    normalized: () => legacyProfile().home,
    empty: () => mkdtempSync(path.join(os.tmpdir(), 'cospace-empty-')),
  };
  for (const representation of DATA_REPRESENTATIONS) {
    const home = fixtures[representation]();
    const database = path.join(home, 'review.sqlite');
    try {
      assert.equal(
        read(database).representation,
        representation,
        `the ${representation} fixture must actually be in that representation`,
      );
      const storage = new SqliteReviewStorage(database);
      try {
        const after = read(database);
        assert.equal(after.representation, 'kernel');
        assert.equal(after.needsConversion, false);
      } finally {
        storage.close();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});
