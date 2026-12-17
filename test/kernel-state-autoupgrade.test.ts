import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { SpaceService } from '../packages/storage-sqlite/src/space-service.ts';
import { SqliteReviewStorage } from '../packages/storage-sqlite/src/review-storage.ts';
import { readDataState } from '../packages/storage-sqlite/src/data-state.ts';
import { ReviewKernel } from '../packages/review-core/index.ts';
import { createDshLocalSpace } from '../adapters/dsh/server/local-space.ts';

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

const aggregateProfile = () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'cospace-aggregate-'));
  const database = path.join(home, 'review.sqlite');
  const db = new DatabaseSync(database);
  const saved = { id: 'doc', version: 1, revision: 2, content: 'Previously edited' };
  const edit = { docId: 'doc', baseVersion: 0, content: saved.content, operationId: 'old-edit' };
  const date = '2026-01-01T00:00:00.000Z';
  const payload = JSON.stringify({
    storageVersion: 1,
    treeRevision: 3,
    documents: [
      {
        ...saved,
        title: saved.content,
        parentId: 'folder',
        sortOrder: 0,
        suggestions: [],
        comments: [],
      },
    ],
    nodes: [
      {
        id: 'folder',
        kind: 'folder',
        name: 'Archive',
        parentId: null,
        sortOrder: 0,
        createdAt: date,
        updatedAt: date,
      },
      {
        id: 'document:doc',
        kind: 'document',
        documentId: 'doc',
        parentId: 'folder',
        sortOrder: 0,
        createdAt: date,
        updatedAt: date,
      },
    ],
    instructions: {
      'doc:doc': { scope: 'document', docId: 'doc', content: 'Keep this', version: 1 },
    },
  });
  try {
    db.exec(`
      CREATE TABLE review_kernel_state (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);
      CREATE TABLE review_kernel_operations (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL, legacy INTEGER NOT NULL DEFAULT 0);
    `);
    db.prepare('INSERT INTO review_kernel_state VALUES(1,?)').run(payload);
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ operation: 'updateContent', input: edit }))
      .digest('hex');
    db.prepare('INSERT INTO review_kernel_operations(id,fingerprint,result) VALUES(?,?,?)').run(
      edit.operationId,
      fingerprint,
      JSON.stringify({ cospaceDocumentId: 'doc', value: saved }),
    );
  } finally {
    db.close();
  }
  return { home, database, edit, saved, payload };
};

test('DSH splits an aggregate profile in place and replays its historical operation', async () => {
  const { home, database, edit, saved, payload } = aggregateProfile();
  const runtime = createDshLocalSpace({ home });
  try {
    assert.equal(readDataState(database).representation, 'aggregate');
    const { kernel } = await runtime.ensure();
    const tree = await kernel.readTree();
    assert.equal(tree.treeRevision, 3);
    assert.equal(tree.documents[0]?.parentId, 'folder');
    assert.equal(tree.nodes[0]?.kind === 'folder' && tree.nodes[0].name, 'Archive');
    assert.deepEqual(await kernel.readInstructions('document', 'doc'), {
      scope: 'document',
      docId: 'doc',
      content: 'Keep this',
      version: 1,
    });
    assert.deepEqual(await kernel.updateContent(edit), saved);
    const nextEdit = {
      ...edit,
      baseVersion: 1,
      content: 'After migration',
      operationId: 'new-edit',
    };
    const next = await kernel.updateContent(nextEdit);
    assert.equal(next.content, 'After migration');
    await runtime.close();

    const backups = readdirSync(home).filter((name) => name.endsWith('.bak'));
    assert.equal(backups.length, 1);
    const backup = backups[0];
    assert.ok(backup);
    for (const file of [database, path.join(home, backup)]) {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
        assert.equal(
          db.prepare('SELECT payload FROM review_kernel_state WHERE id=1').get()?.payload,
          payload,
        );
        assert.ok(db.prepare("SELECT 1 FROM review_kernel_operations WHERE id='old-edit'").get());
      } finally {
        db.close();
      }
    }
    const reopened = createDshLocalSpace({ home });
    try {
      const reopenedKernel = (await reopened.ensure()).kernel;
      assert.equal((await reopenedKernel.readReviewDocument('doc'))?.content, 'After migration');
      assert.deepEqual(await reopenedKernel.updateContent(nextEdit), next);
      assert.deepEqual(await reopenedKernel.updateContent(edit), saved);
      assert.deepEqual(
        readdirSync(home).filter((name) => name.endsWith('.bak')),
        backups,
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('DSH opens a v3 profile in place and retains its original tables and verified backup', async () => {
  const { home, created, suggestion, comment } = legacyProfile();
  const database = path.join(home, 'review.sqlite');
  const runtime = createDshLocalSpace({ home });
  try {
    const legacy = new DatabaseSync(database);
    try {
      const triggers = legacy.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all();
      for (const { name } of triggers) {
        assert.equal(typeof name, 'string');
        legacy.exec(`DROP TRIGGER "${name}"`);
      }
      legacy.exec(`
        ALTER TABLE review_documents DROP COLUMN ui_revision;
        UPDATE space_meta SET value='markdown-text-v3' WHERE key='schema';
        UPDATE cospace_data_layout SET version=3 WHERE id=1;
      `);
    } finally {
      legacy.close();
    }

    const { kernel } = await runtime.ensure();
    const document = await kernel.readReviewDocument(created.id);
    assert.equal(document?.content, created.content);
    assert.equal(document?.suggestions[0]?.id, suggestion.suggestion.id);
    assert.equal(document?.comments[0]?.id, comment.id);
    assert.equal(readDataState(database).representation, 'kernel');
    await runtime.close();

    const backups = readdirSync(home).filter((name) => name.endsWith('.bak'));
    assert.equal(backups.length, 1);
    const backup = backups[0];
    assert.ok(backup);
    for (const file of [database, path.join(home, backup)]) {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
        assert.equal(
          db.prepare("SELECT value FROM space_meta WHERE key='schema'").get()?.value,
          'markdown-text-v3',
        );
        assert.equal(
          db.prepare('SELECT content FROM review_documents').get()?.content,
          document?.content,
        );
      } finally {
        db.close();
      }
    }
    const reopened = createDshLocalSpace({ home });
    try {
      const reopenedKernel = (await reopened.ensure()).kernel;
      assert.deepEqual(await reopenedKernel.readReviewDocument(created.id), document);
      assert.deepEqual(
        readdirSync(home).filter((name) => name.endsWith('.bak')),
        backups,
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await runtime.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a replay import failure rolls back the new layout and the upgrade can retry', () => {
  const { home, created } = legacyProfile();
  const database = path.join(home, 'review.sqlite');
  const db = new DatabaseSync(database);
  try {
    db.exec(`
      CREATE TABLE review_kernel_operations (
        id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL, legacy INTEGER NOT NULL DEFAULT 0
      );
      CREATE TRIGGER prevent_replay_import BEFORE INSERT ON review_kernel_operations
      BEGIN SELECT RAISE(ABORT, 'injected migration replay failure'); END;
    `);
    assert.throws(() => new SqliteReviewStorage(database), /injected migration replay failure/);
    assert.equal(readDataState(database).representation, 'normalized');
    assert.deepEqual(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name IN ('review_kernel_layout','review_kernel_documents','review_kernel_nodes','review_kernel_instructions')",
        )
        .all(),
      [],
    );
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM review_kernel_operations').get()?.n, 0);
    assert.equal(
      db.prepare('SELECT content FROM review_documents').get()?.content,
      created.content,
    );
    assert.equal(readdirSync(home).filter((name) => name.endsWith('.bak')).length, 1);

    db.exec('DROP TRIGGER prevent_replay_import');
    const storage = new SqliteReviewStorage(database);
    try {
      assert.equal(storage.readDocument(created.id)?.content, created.content);
      assert.ok(
        db.prepare("SELECT 1 FROM review_kernel_operations WHERE id='legacy-create'").get(),
      );
    } finally {
      storage.close();
    }
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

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
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_kernel_layout'")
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
    aggregate: () => aggregateProfile().home,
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
