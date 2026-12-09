import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { ReviewStore } from '../packages/storage-sqlite/src/review-core.ts';
import { CommentStore } from '../packages/storage-sqlite/src/comments.ts';
import { SpaceService } from '../packages/storage-sqlite/src/space-service.ts';

test('v2 migration preserves comments and converts legacy processing rows', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-schema-v2-'));
  let store: ReviewStore | null | undefined;
  try {
    const file = path.join(home, 'review.sqlite');
    store = new ReviewStore(file);
    store.createDocument({ id: 'doc', content: 'abc', operationId: 'create' });
    store.db
      .prepare(
        `INSERT INTO space_comments(id,doc_id,quote,body,from_pos,to_pos,doc_version,status)
      VALUES('comment','doc','a','clarify',0,1,0,'pending')`,
      )
      .run();
    store.db.exec(`CREATE TABLE space_comment_processing(
      comment_id TEXT PRIMARY KEY, doc_id TEXT NOT NULL, status TEXT NOT NULL,
      suggestion_ids TEXT NOT NULL, reason TEXT, operation_id TEXT NOT NULL, updated_at TEXT NOT NULL
    );`);
    store.db
      .prepare('INSERT INTO space_comment_processing VALUES(?,?,?,?,?,?,?)')
      .run(
        'comment',
        'doc',
        'needs_clarification',
        '[]',
        'Need context',
        'process-op',
        '2026-01-01T00:00:00.000Z',
      );
    store.db.prepare("UPDATE space_meta SET value='markdown-text-v2' WHERE key='schema'").run();
    store.close();
    store = null;

    store = new ReviewStore(file);
    assert.equal(existsSync(`${file}.pre-v3.bak`), true);
    const result = store.db
      .prepare('SELECT * FROM space_comment_results WHERE comment_id=?')
      .get('comment');
    assert.equal(result?.status, 'needs_clarification');
    assert.equal(result?.reason, 'Need context');
    assert.equal(result?.operation_id, 'process-op');
    assert.equal(
      store.db.prepare('SELECT status FROM space_comments WHERE id=?').get('comment')?.status,
      'pending',
    );
    const comments = new CommentStore(store.db);
    const migratedComment = comments.list('doc').find((item) => item.id === 'comment');
    assert.equal(migratedComment?.processing?.status, 'needs_clarification');
    assert.equal(migratedComment?.processing?.reason, 'Need context');
    assert.equal(
      store.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='space_comment_processing'",
        )
        .get(),
      undefined,
    );
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(store.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
  } finally {
    store?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('v3 schema enforces relations and states and exposes document query indexes', () => {
  const store = new ReviewStore(':memory:');
  try {
    assert.equal(store.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
    const indexes = new Set(
      store.db
        .prepare("SELECT name FROM sqlite_master WHERE type='index'")
        .all()
        .map((row) => row.name),
    );
    assert.ok(indexes.has('review_suggestions_doc_status_order_idx'));
    assert.ok(indexes.has('review_suggestions_doc_order_idx'));
    assert.ok(indexes.has('space_comments_doc_status_idx'));
    store.createDocument({ id: 'doc', content: 'abc', operationId: 'create' });
    assert.throws(() =>
      store.db
        .prepare(
          `INSERT INTO review_suggestions
      (doc_id,status,base_version,from_pos,to_pos,expected,replacement,before_context,after_context,created_order)
      VALUES('doc','unknown',0,0,1,'a','A','','',1)`,
        )
        .run(),
    );
    assert.throws(() =>
      store.db
        .prepare(
          `INSERT INTO review_suggestions
      (doc_id,status,base_version,from_pos,to_pos,expected,replacement,before_context,after_context,created_order)
      VALUES('missing','pending',0,0,1,'a','A','','',1)`,
        )
        .run(),
    );
    const plan = store.db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id FROM review_suggestions
      WHERE doc_id=? AND status IN ('pending','conflicted') ORDER BY created_order`,
      )
      .all('doc')
      .map((row) => row.detail)
      .join(' ');
    assert.match(plan, /review_suggestions_doc_(?:status_)?order_idx/);
    store.db
      .prepare(
        `INSERT INTO space_comments(id,doc_id,quote,body,from_pos,to_pos,doc_version)
      VALUES('comment','doc','a','note',0,1,0)`,
      )
      .run();
    store.db.prepare('DELETE FROM review_documents WHERE id=?').run('doc');
    assert.equal(
      store.db.prepare('SELECT id FROM space_comments WHERE id=?').get('comment'),
      undefined,
    );
  } finally {
    store.close();
  }
});

test('v4 review operation expression index supports safe document deletion with malformed rows', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-operation-index-'));
  const space = new SpaceService(home);
  try {
    const db = space.repository.store.db;
    space.createDocument({ id: 'target', content: 'draft', operationId: 'create-target' });
    db.prepare('INSERT INTO review_operations(id,fingerprint,result) VALUES(?,?,?)').run(
      'target-op',
      'fp',
      JSON.stringify({ id: 'target', content: 'draft', version: 0 }),
    );
    db.prepare('INSERT INTO review_operations(id,fingerprint,result) VALUES(?,?,?)').run(
      'other-op',
      'fp',
      JSON.stringify({ id: 'other', content: 'other body', version: 0 }),
    );
    db.prepare('INSERT INTO review_operations(id,fingerprint,result) VALUES(?,?,?)').run(
      'malformed-op',
      'fp',
      '{invalid json',
    );
    const index = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='review_operations_document_idx'",
      )
      .get();
    assert.ok(index);
    const plan = db
      .prepare(
        "EXPLAIN QUERY PLAN DELETE FROM review_operations WHERE CASE WHEN json_valid(result) THEN CASE WHEN json_type(result,'$.content')='text' THEN json_extract(result,'$.id') END END=?",
      )
      .all('target')
      .map((row) => row.detail)
      .join(' ');
    assert.match(plan, /review_operations_document_idx/);
    space.deleteDocument('target');
    assert.equal(
      db.prepare('SELECT id FROM review_operations WHERE id=?').get('target-op'),
      undefined,
    );
    assert.equal(
      db.prepare('SELECT id FROM review_operations WHERE id=?').get('other-op')?.id,
      'other-op',
    );
    assert.equal(
      db.prepare('SELECT id FROM review_operations WHERE id=?').get('malformed-op')?.id,
      'malformed-op',
    );
  } finally {
    space.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('the Rust v4 schema layout preserves documents, suggestions, comments, and collaboration settings', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-rust-v4-'));
  const file = path.join(home, 'review.sqlite');
  let legacy: DatabaseSync | null = new DatabaseSync(file);
  let store: ReviewStore | null | undefined;
  try {
    legacy.exec(
      readFileSync(new URL('./fixtures/rust-review-schema-v4.sql', import.meta.url), 'utf8'),
    );
    legacy.exec(`
      INSERT INTO review_documents(id,version,content,created_at,updated_at) VALUES('rust-doc',0,'Draft text','2026-01-01','2026-01-01');
      INSERT INTO review_suggestions(doc_id,status,base_version,from_pos,to_pos,expected,replacement,before_context,after_context,created_order,author,explanation)
        VALUES('rust-doc','pending',0,0,5,'Draft','Reviewed','',' text',1,'Agent','Clarify the wording');
      INSERT INTO space_comments(id,doc_id,quote,body,from_pos,to_pos,doc_version,status,context_before,context_after)
        VALUES('rust-comment','rust-doc','Draft','Please clarify',0,5,0,'pending','',' text');
      INSERT INTO collaboration_instructions(scope,content,version,updated_at) VALUES('global','Keep the original tone',3,'2026-01-01');
      INSERT INTO space_meta(key,value) VALUES('schema','markdown-text-v4');
      INSERT INTO cospace_data_layout(id,version) VALUES(1,4);
      INSERT INTO cospace_migrations(id) VALUES('sqlite-schema-v4');
    `);
    legacy.close();
    legacy = null;

    store = new ReviewStore(file);
    assert.equal(store.readDocument('rust-doc').content, 'Draft text');
    assert.equal(store.readDocument('rust-doc').suggestions[0]!.replacement, 'Reviewed');
    assert.equal(
      store.db.prepare('SELECT body FROM space_comments WHERE id=?').get('rust-comment')?.body,
      'Please clarify',
    );
    assert.equal(
      store.db.prepare("SELECT content FROM collaboration_instructions WHERE scope='global'").get()
        ?.content,
      'Keep the original tone',
    );
    assert.equal(store.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(
      existsSync(`${file}.pre-v5.bak`),
      true,
      'v4 to v5 migration keeps a verified rollback copy',
    );
    const backup = new DatabaseSync(`${file}.pre-v5.bak`, { readOnly: true });
    try {
      assert.equal(
        backup.prepare('SELECT version FROM cospace_data_layout WHERE id=1').get()?.version,
        4,
      );
      assert.equal(
        backup.prepare('SELECT content FROM review_documents WHERE id=?').get('rust-doc')?.content,
        'Draft text',
      );
    } finally {
      backup.close();
    }
  } finally {
    legacy?.close();
    store?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('v4 migration rejects unknown columns without changing the original database', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-v4-unknown-column-'));
  const file = path.join(home, 'review.sqlite');
  let store: ReviewStore | null | undefined;
  try {
    store = new ReviewStore(file);
    store.createDocument({ id: 'doc', content: 'kept', operationId: 'create' });
    store.db.exec(
      "ALTER TABLE review_documents ADD COLUMN private_extension TEXT; UPDATE review_documents SET private_extension='preserve'; UPDATE cospace_data_layout SET version=4",
    );
    store.close();
    store = null;
    assert.throws(() => new ReviewStore(file), { code: 'DATA_LAYOUT_MISMATCH' });
    const original = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(
        original.prepare('SELECT private_extension FROM review_documents WHERE id=?').get('doc')
          ?.private_extension,
        'preserve',
      );
      assert.equal(
        original.prepare('SELECT version FROM cospace_data_layout WHERE id=1').get()?.version,
        4,
      );
    } finally {
      original.close();
    }
  } finally {
    store?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('v3 databases migrate through the unified migration module to v5 with zeroed revisions and verified backup', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-schema-v3-v4-'));
  const file = path.join(home, 'review.sqlite');
  let store: ReviewStore | null | undefined;
  try {
    store = new ReviewStore(file);
    store.createDocument({ id: 'doc', content: 'draft', operationId: 'create' });
    store.propose({
      docId: 'doc',
      baseVersion: 0,
      from: 0,
      to: 5,
      expected: 'draft',
      replacement: 'review',
      operationId: 'proposal',
    });
    store.db.exec(`DROP TRIGGER review_documents_revision;
      DROP TRIGGER review_suggestions_revision_insert;
      DROP TRIGGER review_suggestions_revision_update;
      DROP TRIGGER review_suggestions_revision_delete;
      DROP TRIGGER space_comments_revision_insert;
      DROP TRIGGER space_comments_revision_update;
      DROP TRIGGER space_comments_revision_delete;
      DROP TRIGGER comment_results_revision_insert;
      DROP TRIGGER comment_results_revision_update;
      DROP TRIGGER comment_results_revision_delete;
      ALTER TABLE review_documents DROP COLUMN ui_revision;
      UPDATE space_meta SET value='markdown-text-v3' WHERE key='schema';
      UPDATE cospace_data_layout SET version=3 WHERE id=1;`);
    store.close();
    store = null;

    store = new ReviewStore(file);
    assert.equal(
      store.db.prepare("SELECT value FROM space_meta WHERE key='schema'").get()?.value,
      'markdown-text-v4',
    );
    assert.equal(
      store.db.prepare('SELECT version FROM cospace_data_layout WHERE id=1').get()?.version,
      5,
    );
    assert.equal(
      store.db.prepare('SELECT count(*) n FROM space_nodes WHERE document_id=?').get('doc')?.n,
      1,
    );
    assert.equal(store.readDocument('doc').revision, 0);
    assert.equal(store.readDocument('doc').suggestions[0]!.replacement, 'review');
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(store.db.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');

    const backup = new DatabaseSync(`${file}.pre-v4.bak`, { readOnly: true });
    try {
      assert.equal(
        backup.prepare("SELECT value FROM space_meta WHERE key='schema'").get()?.value,
        'markdown-text-v3',
      );
      assert.equal(
        backup.prepare('SELECT content FROM review_documents WHERE id=?').get('doc')?.content,
        'draft',
      );
    } finally {
      backup.close();
    }

    const suggestionId = store.db
      .prepare('SELECT id FROM review_suggestions WHERE doc_id=?')
      .get('doc')?.id;
    assert.ok(suggestionId !== undefined);
    store.db
      .prepare("UPDATE review_suggestions SET status='rejected' WHERE id=?")
      .run(suggestionId);
    assert.equal(store.readDocument('doc').revision, 1);
  } finally {
    store?.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('concurrent first opens serialize v2 migration and keep one verified backup', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-schema-race-'));
  const file = path.join(home, 'review.sqlite');
  let store: ReviewStore | null | undefined;
  try {
    store = new ReviewStore(file);
    store.createDocument({ id: 'doc', content: 'body', operationId: 'create' });
    store.db.prepare("UPDATE space_meta SET value='markdown-text-v2' WHERE key='schema'").run();
    store.close();
    store = null;
    const moduleUrl = new URL('../packages/storage-sqlite/src/review-core.ts', import.meta.url)
      .href;
    const script = `import {ReviewStore} from ${JSON.stringify(moduleUrl)}; const store=new ReviewStore(process.argv[1]); if(store.readDocument('doc').content!=='body') process.exitCode=1; store.close();`;
    await Promise.all(
      Array.from({ length: 4 }, () =>
        promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, file]),
      ),
    );
    const verify = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(
        verify.prepare("SELECT value FROM space_meta WHERE key='schema'").get()?.value,
        'markdown-text-v4',
      );
      assert.equal(verify.prepare('SELECT count(*) AS n FROM review_documents').get()?.n, 1);
      assert.equal(verify.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');
    } finally {
      verify.close();
    }
    assert.equal(existsSync(`${file}.pre-v3.bak`), true);
  } finally {
    store?.close();
    rmSync(home, { recursive: true, force: true });
  }
});
