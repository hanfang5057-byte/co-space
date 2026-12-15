import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ReviewStore } from '../packages/storage-sqlite/src/review-core.ts';
import { renderMarkdown } from '../packages/review-ui/src/markdown.ts';
import {
  createServices,
  documentFromMarkdown,
  type KernelSpaceChange,
} from './support/node-services.ts';
const err = (code: string) => (error: unknown) =>
  error !== null && typeof error === 'object' && 'code' in error && error.code === code;

function readDocument(space: ReturnType<typeof createServices>['space'], id: string) {
  const document = space.readDocument(id);
  assert.ok(document);
  return document;
}

function rewriteStoredContent(
  storage: ReturnType<typeof createServices>['storage'],
  docId: string,
  content: string,
) {
  const row = storage.db
    .prepare('SELECT payload FROM review_kernel_documents WHERE id=?')
    .get(docId) as { payload?: unknown } | undefined;
  assert.ok(row && typeof row.payload === 'string');
  const document: Record<string, unknown> = JSON.parse(row.payload);
  document.content = content;
  storage.db
    .prepare('UPDATE review_kernel_documents SET payload=? WHERE id=?')
    .run(JSON.stringify(document), docId);
}

test('Markdown source is persisted; independent suggestions map and apply in any order', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md-core-'));
  const services = createServices(dir);
  const { space } = services;
  try {
    const md = '# Title\n\n- apple\n- pear\n';
    const document = space.createDocument({ content: md, operationId: 'create' });
    const docId = document.id;
    const a = md.indexOf('apple'),
      p = md.indexOf('pear');
    const s1 = space.propose({
      docId,
      baseVersion: 0,
      from: a,
      to: a + 5,
      expected: 'apple',
      replacement: 'plum',
      author: 'Claude',
      explanation: '用更贴切的词语替换。',
      operationId: 's1',
    });
    const metadata = readDocument(space, docId).suggestions[0];
    assert.ok(metadata);
    assert.equal(metadata.author, 'claude');
    assert.equal(metadata.explanation, '用更贴切的词语替换。');
    assert.ok(metadata.createdAt && Number.isFinite(Date.parse(metadata.createdAt)));
    const s2 = space.propose({
      docId,
      baseVersion: 0,
      from: p,
      to: p + 4,
      expected: 'pear',
      replacement: 'fig',
      operationId: 's2',
    });
    assert.equal(readDocument(space, docId).content, md);
    space.decide({
      docId,
      suggestionId: String(s2.id),
      decision: 'accept',
      operationId: 'accept2',
    });
    const d = readDocument(space, docId);
    assert.equal(d.suggestions[0]!.from, a);
    assert.equal(d.suggestions[0]!.expected, 'apple');
    space.decide({
      docId,
      suggestionId: String(s1.id),
      decision: 'accept',
      operationId: 'accept1',
    });
    assert.equal(readDocument(space, docId).content, '# Title\n\n- plum\n- fig\n');
  } finally {
    services.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('accepting an earlier longer suggestion rebases and preserves the later suggestion', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md-rebase-'));
  const services = createServices(dir);
  const { space } = services;
  try {
    const document = space.createDocument({
      content: 'alpha beta',
      operationId: 'create-rebase',
    });
    const docId = document.id;
    const first = space.propose({
      docId,
      baseVersion: 0,
      from: 0,
      to: 5,
      expected: 'alpha',
      replacement: 'a much longer alpha',
      operationId: 'first-rebase',
    });
    const second = space.propose({
      docId,
      baseVersion: 0,
      from: 6,
      to: 10,
      expected: 'beta',
      replacement: 'BETA',
      operationId: 'second-rebase',
    });
    assert.equal(
      space.decide({
        docId,
        suggestionId: String(first.id),
        decision: 'accept',
        operationId: 'accept-first',
      }).status,
      'accepted',
    );
    const later = readDocument(space, docId).suggestions.find(
      (item) => String(item.id) === String(second.id),
    );
    assert.ok(later);
    assert.equal(later.status, 'pending');
    assert.equal(later.from, 'a much longer alpha'.length + 1);
    assert.equal(
      space.decide({
        docId,
        suggestionId: String(second.id),
        decision: 'accept',
        operationId: 'accept-second',
      }).status,
      'accepted',
    );
    assert.equal(readDocument(space, docId).content, 'a much longer alpha BETA');
    assert.equal(
      space.decide({
        docId,
        suggestionId: String(second.id),
        decision: 'accept',
        operationId: 'accept-second-again',
      }).status,
      'already_decided',
    );
  } finally {
    services.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('suggestion metadata normalizes unknown Agents and validates concise explanations', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md-metadata-'));
  const services = createServices(dir);
  const { space } = services;
  try {
    const document = space.createDocument({ content: 'abc', operationId: 'meta-create' });
    const docId = document.id;
    assert.throws(
      () =>
        space.propose({
          docId,
          baseVersion: 0,
          from: 0,
          to: 1,
          expected: 'a',
          replacement: 'A',
          author: 'codex',
          explanation: 'x'.repeat(201),
          operationId: 'too-long',
        }),
      err('INVALID_INPUT'),
    );
    const proposal = space.propose({
      docId,
      baseVersion: 0,
      from: 0,
      to: 1,
      expected: 'a',
      replacement: 'A',
      author: 'unknown-agent',
      operationId: 'legacy-agent',
    });
    // A well-formed label is kept as written: the vocabulary is display-only, so
    // a third-party Agent stays identifiable without a new release.
    assert.equal(proposal.suggestion.author, 'unknown-agent');
    assert.equal(proposal.suggestion.explanation, '');
    const unusable = space.propose({
      docId,
      baseVersion: 0,
      from: 1,
      to: 2,
      expected: 'b',
      replacement: 'B',
      author: 'Bad Label!',
      operationId: 'bad-label',
    });
    // Anything that cannot be a label collapses to the `agent` sentinel.
    assert.equal(unusable.suggestion.author, 'agent');
  } finally {
    services.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('same-point insertions keep creation order regardless of decision order', () => {
  for (const decisions of [
    ['second', 'first'],
    ['first', 'second'],
  ]) {
    const dir = mkdtempSync(path.join(tmpdir(), 'md-insertion-order-'));
    const services = createServices(dir);
    const { space } = services;
    try {
      const document = space.createDocument({ content: 'ab', operationId: 'c' });
      const docId = document.id;
      const first = space.propose({
        docId,
        baseVersion: 0,
        from: 1,
        to: 1,
        expected: '',
        replacement: 'B',
        operationId: 'first',
      });
      const second = space.propose({
        docId,
        baseVersion: 0,
        from: 1,
        to: 1,
        expected: '',
        replacement: 'C',
        operationId: 'second',
      });
      const byName: Record<string, typeof first> = { first, second };
      decisions.forEach((name, index) =>
        space.decide({
          docId,
          suggestionId: String(byName[name]!.id),
          decision: 'accept',
          operationId: `decision-${index}`,
        }),
      );
      assert.equal(
        readDocument(space, docId).content,
        'aBCb',
        `decision order ${decisions.join(' then ')}`,
      );
    } finally {
      services.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('overlap, stale content, surrogate split, idempotency and restart are guarded', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md-guard-'));
  let services: ReturnType<typeof createServices> | undefined;
  try {
    services = createServices(dir);
    let space = services.space;
    const document = space.createDocument({ content: 'A😀 B', operationId: 'c' });
    const docId = document.id;
    const p = space.propose({
      docId,
      baseVersion: 0,
      from: 4,
      to: 5,
      expected: 'B',
      replacement: 'C',
      operationId: 'p',
    });
    assert.throws(
      () =>
        space.propose({
          docId,
          baseVersion: 0,
          from: 1,
          to: 2,
          expected: '\ud83d',
          replacement: 'x',
          operationId: 'bad',
        }),
      err('INVALID_RANGE'),
    );
    assert.throws(
      () =>
        space.propose({
          docId,
          baseVersion: 0,
          from: 4,
          to: 5,
          expected: 'B',
          replacement: 'x',
          operationId: 'overlap',
        }),
      err('OVERLAPPING_SUGGESTION'),
    );
    services.close();
    services = createServices(dir);
    space = services.space;
    assert.equal(readDocument(space, docId).suggestions[0]!.id, p.id);
    const result = space.decide({
      docId,
      suggestionId: String(p.id),
      decision: 'accept',
      operationId: 'yes',
    });
    assert.deepEqual(
      space.decide({ docId, suggestionId: String(p.id), decision: 'accept', operationId: 'yes' }),
      result,
    );
    assert.equal(readDocument(space, docId).content, 'A😀 C');
  } finally {
    services?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a stale decision becomes a conflicted suggestion and returns the current document', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md-decision-conflict-'));
  const services = createServices(dir);
  const { space } = services;
  const revisions: KernelSpaceChange[] = [];
  const unsubscribe = services.subscribeChanges((event) => revisions.push(event));
  try {
    const document = space.createDocument({
      content: 'alpha beta',
      operationId: 'create-conflict',
    });
    const docId = document.id;
    const proposal = space.propose({
      docId,
      baseVersion: 0,
      from: 0,
      to: 5,
      expected: 'alpha',
      replacement: 'ALPHA',
      operationId: 'proposal-conflict',
    });
    // Simulate an out-of-band content change that has no safe change-log mapping.
    rewriteStoredContent(services.storage, docId, 'changed beta');
    const decision = {
      docId,
      suggestionId: String(proposal.suggestion.id),
      decision: 'accept' as const,
      operationId: 'stale-accept',
    };
    const result = space.decide(decision);
    assert.equal(result.status, 'conflicted');
    const current = readDocument(space, docId);
    assert.equal(current.content, 'changed beta');
    assert.equal(current.suggestions[0]!.status, 'conflicted');
    assert.equal(space.decide(decision).status, 'conflicted');
    assert.ok(
      revisions.some(
        (event) =>
          event.type === 'changed' &&
          event.documentId === docId &&
          event.revision === current.revision,
      ),
    );
  } finally {
    unsubscribe();
    services.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an atomic decision batch rolls back accepted rows when a later target is stale', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md-decision-batch-'));
  const services = createServices(dir);
  const { space } = services;
  try {
    const document = space.createDocument({
      content: 'alpha beta',
      operationId: 'batch-create',
    });
    const docId = document.id;
    const first = space.propose({
      docId,
      baseVersion: 0,
      from: 0,
      to: 5,
      expected: 'alpha',
      replacement: 'ALPHA',
      operationId: 'batch-first',
    });
    const second = space.propose({
      docId,
      baseVersion: 0,
      from: 6,
      to: 10,
      expected: 'beta',
      replacement: 'BETA',
      operationId: 'batch-second',
    });
    rewriteStoredContent(services.storage, docId, 'alpha BETX');
    assert.throws(
      () =>
        space.decideBatch([
          {
            docId,
            suggestionId: String(first.id),
            decision: 'accept',
            operationId: 'batch-accept-first',
          },
          {
            docId,
            suggestionId: String(second.id),
            decision: 'accept',
            operationId: 'batch-accept-second',
          },
        ]),
      err('DECISION_CONFLICT'),
    );
    const current = readDocument(space, docId);
    assert.equal(current.content, 'alpha BETX');
    assert.deepEqual(
      current.suggestions.map((item) => item.status),
      ['pending', 'pending'],
    );
    assert.equal(readDocument(space, docId).revision, current.revision);
  } finally {
    services.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('accepted Markdown replacement renders the same inline style as its pending preview', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md-style-'));
  const services = createServices(dir);
  const { space } = services;
  try {
    const content = '# 行内样式\n\n普通、**粗体**、删除线。';
    const document = space.createDocument({ content, operationId: 'create-style' });
    const docId = document.id;
    const expected = '**粗体**',
      from = content.indexOf(expected);
    const suggestion = space.propose({
      docId,
      baseVersion: 0,
      from,
      to: from + expected.length,
      expected,
      replacement: '**加粗文本**',
      operationId: 'replace-style',
    });
    const before = readDocument(space, docId);
    const preview = renderMarkdown(before.content, before.suggestions);
    assert.match(
      preview,
      /<strong><del[^>]*><strong>粗体<\/strong><\/del><ins[^>]*>加粗文本<\/ins><\/strong>/,
    );
    assert.ok(preview.indexOf('加粗文本') < preview.indexOf('、删除线。'));

    space.decide({
      docId,
      suggestionId: String(suggestion.id),
      decision: 'accept',
      operationId: 'accept-style',
    });
    const accepted = readDocument(space, docId);
    assert.equal(accepted.content, '# 行内样式\n\n普通、**加粗文本**、删除线。');
    const finalHtml = renderMarkdown(accepted.content);
    assert.match(finalHtml, /<strong><span[^>]*>加粗文本<\/span><\/strong>/);
    assert.doesNotMatch(finalHtml, /<(?:del|ins)\b/);
  } finally {
    services.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Markdown comments use source offsets and rebase after accepted replacements', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md-comment-'));
  const services = createServices(dir);
  const { space } = services;
  try {
    const md = documentFromMarkdown('# X\n\n- alpha\n- beta\n');
    const document = space.createDocument({ content: md, operationId: 'c' });
    const docId = document.id;
    const at = md.indexOf('beta');
    const note = space.createComment({
      docId,
      quote: 'beta',
      body: 'note',
      anchor: { from: at, to: at + 4, version: 0 },
      operationId: 'note',
    });
    const p = space.propose({
      docId,
      baseVersion: 0,
      from: md.indexOf('alpha'),
      to: md.indexOf('alpha') + 5,
      expected: 'alpha',
      replacement: 'gamma',
      operationId: 'p',
    });
    space.decide({
      docId,
      suggestionId: String(p.id),
      decision: 'accept',
      operationId: 'a',
    });
    const presented = await space.readReviewDocument(docId);
    assert.ok(presented);
    const after = presented.comments.find((comment) => comment.id === note.id);
    assert.ok(after);
    assert.equal(after.stale, false);
    assert.ok(after.resolved);
    assert.equal(after.resolved.from, md.indexOf('beta'));
  } finally {
    services.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('comment proposal processing links suggestions and replays idempotently', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md-comment-complete-'));
  const services = createServices(dir);
  const { space } = services;
  try {
    const document = space.createDocument({
      content: 'alpha beta',
      operationId: 'create-comments',
    });
    const docId = document.id;
    const first = space.createComment({
      docId,
      quote: 'alpha',
      body: 'Improve this',
      anchor: { from: 0, to: 5, version: 0 },
      operationId: 'comment-first',
    });
    const second = space.createComment({
      docId,
      quote: 'beta',
      body: 'Clarify this',
      anchor: { from: 6, to: 10, version: 0 },
      operationId: 'comment-second',
    });
    const input = {
      docId,
      baseVersion: 0,
      from: 0,
      to: 5,
      expected: 'alpha',
      replacement: 'Alpha',
      operationId: 'comment-proposal',
      commentId: first.id,
    };
    const proposal = space.proposeWithComment(input);
    space.propose({
      docId,
      baseVersion: 0,
      from: 6,
      to: 10,
      expected: 'beta',
      replacement: 'Beta',
      operationId: 'comment-proposal-2',
    });
    const doc = readDocument(space, docId);
    assert.equal(doc.comments.find((comment) => comment.id === first.id)?.status, 'processed');
    assert.deepEqual(
      doc.comments.find((comment) => comment.id === first.id)?.processing?.suggestionIds,
      [String(proposal.suggestion.id)],
    );
    assert.equal(doc.comments.find((comment) => comment.id === second.id)?.status, 'pending');
    const replay = space.proposeWithComment(input);
    assert.equal(replay.suggestion.id, proposal.suggestion.id);
    const replayDocument = readDocument(space, docId);
    assert.equal(
      replayDocument.comments.find((comment) => comment.id === first.id)?.processing?.suggestionIds
        ?.length,
      1,
    );
    assert.equal(replayDocument.suggestions.length, 2);
    assert.throws(
      () => space.proposeWithComment({ ...input, commentId: second.id }),
      err('OPERATION_ID_CONFLICT'),
    );
    assert.throws(
      () =>
        space.proposeWithComment({
          ...input,
          from: 10,
          to: 10,
          expected: '',
          replacement: '!',
          operationId: 'missing-comment',
          commentId: 'missing',
        }),
      err('COMMENT_NOT_FOUND'),
    );
    assert.equal(readDocument(space, docId).suggestions.length, 2);
  } finally {
    services.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('unmarked review databases are rejected without deleting user data', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md-unsupported-'));
  let s: ReviewStore | null = null;
  try {
    s = new ReviewStore(path.join(dir, 'db'));
    s.createDocument({ id: 'keep', content: '# Preserve me', operationId: 'create-keep' });
    s.close();
    s = null;
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(dir, 'db'));
    db.exec('DROP TABLE space_meta;');
    db.close();
    assert.throws(
      () => new ReviewStore(path.join(dir, 'db')),
      (error: unknown) =>
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'UNSUPPORTED_SCHEMA',
    );
    const verify = new DatabaseSync(path.join(dir, 'db'));
    try {
      assert.equal(
        verify.prepare('SELECT content FROM review_documents WHERE id=?').get('keep')?.content,
        '# Preserve me',
      );
    } finally {
      verify.close();
    }
  } finally {
    s?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('version one databases migrate transactionally to the current version', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'md-v1-migration-'));
  let store: ReviewStore | undefined;
  try {
    const file = path.join(dir, 'db');
    const legacy = new DatabaseSync(file);
    legacy.exec(`CREATE TABLE space_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    INSERT INTO space_meta VALUES('schema','markdown-text-v1');
    CREATE TABLE review_documents(id TEXT PRIMARY KEY,version INTEGER NOT NULL,content TEXT NOT NULL);
    INSERT INTO review_documents VALUES('kept',0,'# Kept');
    CREATE TABLE review_suggestions(id INTEGER PRIMARY KEY AUTOINCREMENT,doc_id TEXT NOT NULL,status TEXT NOT NULL,base_version INTEGER NOT NULL,from_pos INTEGER NOT NULL,to_pos INTEGER NOT NULL,expected TEXT NOT NULL,replacement TEXT NOT NULL,before_context TEXT NOT NULL,after_context TEXT NOT NULL,created_order INTEGER NOT NULL);
    INSERT INTO review_suggestions VALUES(7,'kept','pending',0,2,6,'Kept','Safe','##','',1);
    CREATE TABLE review_operations(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT NOT NULL);
    CREATE TABLE review_changes(doc_id TEXT NOT NULL,version INTEGER NOT NULL,from_pos INTEGER NOT NULL,to_pos INTEGER NOT NULL,inserted_length INTEGER NOT NULL,PRIMARY KEY(doc_id,version));`);
    legacy.close();
    store = new ReviewStore(path.join(dir, 'db'));
    assert.equal(
      store.db.prepare("SELECT value FROM space_meta WHERE key='schema'").get()?.value,
      'markdown-text-v4',
    );
    assert.equal(store.readDocument('kept').content, '# Kept');
    assert.deepEqual(
      store.readDocument('kept').suggestions.map(({ id, author, createdAt, explanation }) => ({
        id,
        author,
        createdAt,
        explanation,
      })),
      [{ id: '7', author: 'agent', createdAt: null, explanation: '' }],
    );
    const backup = new DatabaseSync(path.join(dir, 'db.pre-v3.bak'), { readOnly: true });
    try {
      assert.equal(
        backup.prepare('SELECT content FROM review_documents WHERE id=?').get('kept')?.content,
        '# Kept',
      );
    } finally {
      backup.close();
    }
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
