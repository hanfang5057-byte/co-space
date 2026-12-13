/**
 * Offline import fixture: SpaceService only writes the historical normalized
 * rows the importer must read. The importer itself runs the current migration.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SpaceService } from '../packages/storage-sqlite/src/space-service.ts';
import { acquireProfileOwnership } from '../packages/profile/index.ts';

test('DSH import preserves source, merges non-conflicting rows, and rolls back ID collisions', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-dsh-migration-test-'));
  const source = path.join(root, 'legacy'),
    target = path.join(root, 'shared');
  try {
    let db = new SpaceService(source);
    db.createDocument({ id: 'legacy-doc', content: '# Legacy', operationId: 'legacy-create' });
    db.close();
    db = new SpaceService(target);
    db.createDocument({ id: 'shared-doc', content: '# Shared', operationId: 'shared-create' });
    db.close();
    const run = (from: string, to: string) =>
      spawnSync(
        process.execPath,
        ['scripts/migrate-data.mts', '--from', 'dsh', '--source', from, '--target', to],
        { encoding: 'utf8' },
      );
    const imported = run(source, target);
    assert.equal(imported.status, 0, imported.stderr);
    assert.match(imported.stdout, /"status":"imported"/);
    const retried = run(source, target);
    assert.equal(retried.status, 0, retried.stderr);
    db = new SpaceService(target);
    assert.equal(db.readDocument('legacy-doc').content, '# Legacy');
    assert.equal(db.readDocument('shared-doc').content, '# Shared');
    db.close();
    assert.ok(
      readdirSync(source).includes('review.sqlite'),
      'the source database remains in place',
    );
    const duplicate = path.join(root, 'duplicate');
    db = new SpaceService(duplicate);
    db.createDocument({ id: 'legacy-doc', content: '# Conflict', operationId: 'conflict-create' });
    db.close();
    const conflict = run(source, duplicate);
    assert.equal(conflict.status, 1);
    assert.match(conflict.stderr, /Import conflict/);
    db = new SpaceService(duplicate);
    assert.equal(db.readDocument('legacy-doc').content, '# Conflict');
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('shared-store import requires a target and refuses a live target profile', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-profile-migration-'));
  const source = path.join(root, 'source'),
    target = path.join(root, 'target');
  let release;
  try {
    const sourceDb = new SpaceService(source);
    sourceDb.createDocument({ id: 'doc', content: '# Source', operationId: 'source-create' });
    sourceDb.close();
    const noTarget = spawnSync(
      process.execPath,
      ['scripts/migrate-data.mts', '--from', 'shared', '--source', source],
      { encoding: 'utf8' },
    );
    assert.equal(noTarget.status, 2);
    release = acquireProfileOwnership(target);
    const busy = spawnSync(
      process.execPath,
      ['scripts/migrate-data.mts', '--from', 'shared', '--source', source, '--target', target],
      { encoding: 'utf8' },
    );
    assert.equal(busy.status, 1);
    assert.match(busy.stderr, /owns this data profile/);
    release();
    release = null;
    const imported = spawnSync(
      process.execPath,
      ['scripts/migrate-data.mts', '--from', 'shared', '--source', source, '--target', target],
      { encoding: 'utf8' },
    );
    assert.equal(imported.status, 0, imported.stderr);
    const db = new SpaceService(target);
    assert.equal(db.readDocument('doc').content, '# Source');
    db.close();
  } finally {
    release?.();
    rmSync(root, { recursive: true, force: true });
  }
});

test('import refuses a source or target the runtime would not read', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-import-representation-'));
  const legacy = path.join(root, 'legacy'),
    converted = path.join(root, 'converted'),
    empty = path.join(root, 'empty');
  try {
    const db = new SpaceService(legacy);
    db.createDocument({ id: 'legacy-doc', content: '# Legacy', operationId: 'legacy-create' });
    db.close();
    // Convert the copy so it holds the aggregate state the runtime reads.
    const { SqliteReviewStorage } =
      await import('../packages/storage-sqlite/src/review-storage.ts');
    const { copyFileSync } = await import('node:fs');
    mkdirSync(converted, { recursive: true });
    copyFileSync(path.join(legacy, 'review.sqlite'), path.join(converted, 'review.sqlite'));
    const storage = new SqliteReviewStorage(path.join(converted, 'review.sqlite'));
    storage.close();

    const run = (from: string, to: string) =>
      spawnSync(
        process.execPath,
        ['scripts/migrate-data.mts', '--from', 'dsh', '--source', from, '--target', to],
        { encoding: 'utf8' },
      );

    const kernelSource = run(converted, empty);
    assert.equal(kernelSource.status, 1);
    assert.match(kernelSource.stderr, /already uses the current data layout/);
    assert.ok(readdirSync(converted).includes('review.sqlite'), 'the source is never touched');

    const kernelTarget = run(legacy, converted);
    assert.equal(kernelTarget.status, 1);
    assert.match(kernelTarget.stderr, /target profile already uses the current data layout/);
    const untouched = new SpaceService(legacy);
    assert.equal(untouched.readDocument('legacy-doc').content, '# Legacy');
    untouched.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
