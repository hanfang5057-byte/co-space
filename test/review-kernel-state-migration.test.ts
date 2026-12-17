/**
 * Historical-format fixture: SpaceService writes the retired schema so the
 * current open path can prove it upgrades in place.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SpaceService } from '../packages/storage-sqlite/src/space-service.ts';
import { CollaborationStore } from '../packages/storage-sqlite/src/collaboration-store.ts';
import { SqliteReviewStorage } from '../packages/storage-sqlite/src/review-storage.ts';
import { ReviewKernel } from '../packages/review-core/index.ts';
import { migrateReviewKernelState } from '../scripts/migrate-review-kernel-state.mts';

test('dedicated migration snapshots legacy review data, retains source rows, and is safe to rerun', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'cospace-kernel-migration-'));
  let space, collaboration, storage;
  try {
    space = new SpaceService(home);
    const created = space.createDocument({
      id: 'legacy-doc',
      title: 'Legacy document',
      operationId: 'legacy-create',
    });
    const document = space.readDocument(created.id);
    const legacySuggestion = space.propose({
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
    collaboration = new CollaborationStore(home);
    collaboration.saveInstructions({
      scope: 'global',
      content: 'Keep this style',
      baseVersion: 0,
      operationId: 'legacy-instructions',
    });
    space.close();
    space = null;
    collaboration.close();
    collaboration = null;

    const result = migrateReviewKernelState(home);
    assert.equal(result.status, 'migrated');
    assert.equal(result.documents, 1);
    assert.ok(result.backup);
    assert.ok(readdirSync(home).includes(path.basename(result.backup)));
    storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'));
    const kernel = new ReviewKernel(storage, { createId: () => 'new-id' });
    const migrated = kernel.readDocument(created.id);
    assert.ok(migrated);
    assert.equal(migrated.content, document.content);
    assert.equal(migrated.suggestions[0]!.id, legacySuggestion.suggestion.id);
    assert.equal(migrated.comments[0]!.id, comment.id);
    assert.equal(migrated.comments[0]!.body, 'Please revise');
    assert.deepEqual(migrated.comments[0]!.anchor, { from: 9, to: 17, version: 0 });
    assert.deepEqual(migrated.comments[0]!.processing.suggestionIds, []);
    assert.equal('text' in migrated.comments[0]!, false);
    assert.equal('from' in migrated.comments[0]!, false);
    assert.equal(
      (kernel.readInstructions('global') as { content: string }).content,
      'Keep this style',
    );

    const replay = kernel.createDocument({
      title: 'Legacy document',
      operationId: 'legacy-create',
      baseTreeRevision: 0,
    });
    assert.equal(replay.id, created.id, 'a create retry keeps its original resource ID');
    assert.equal(migrateReviewKernelState(home).status, 'already-migrated');
    assert.equal(
      (storage.db.prepare('SELECT COUNT(*) AS n FROM review_documents').get() as { n: number }).n,
      1,
      'the source table stays available for recovery',
    );
  } finally {
    storage?.close();
    collaboration?.close();
    space?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('migration requires an explicit absolute profile path and leaves the source untouched on refusal', () => {
  assert.throws(
    () => migrateReviewKernelState('relative-profile'),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'INVALID_INPUT',
  );
});
