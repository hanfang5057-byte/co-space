import assert from 'node:assert/strict';
import test from 'node:test';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

const entry = [
  "import { IndexedDbReviewStorage } from './packages/storage-indexeddb/index.ts';",
  "import { ReviewKernel } from './packages/review-core/index.ts';",
  'window.__domainBrowserProbe = async () => {',
  "  const NOW = '2026-01-01T00:00:00.000Z';",
  '  let serial = 0;',
  '  const makeKernel = () =>',
  '    new ReviewKernel(new IndexedDbReviewStorage(), {',
  '      createId: () => `browser-${++serial}`,',
  '      now: () => NOW,',
  '    });',
  '  const first = makeKernel();',
  "  const created = await first.createDocument({ content: 'abcdef', baseTreeRevision: 0, operationId: 'browser-create' });",
  '  const base = await first.storage.readDocument(created.id);',
  '  const second = makeKernel();',
  '  const concurrent = await Promise.allSettled([',
  '    first.createComment({',
  '      docId: created.id, quote: "abc", body: "First browser comment",',
  '      anchor: { from: 0, to: 3, version: 0 }, revision: base.revision,',
  '      operationId: "browser-comment-a",',
  '    }),',
  '    second.createComment({',
  '      docId: created.id, quote: "abc", body: "Second browser comment",',
  '      anchor: { from: 0, to: 3, version: 0 }, revision: base.revision,',
  '      operationId: "browser-comment-b",',
  '    }),',
  '  ]);',
  '  const codes = concurrent',
  '    .map((result) => result.status === "fulfilled" ? "ok" : (result.reason && result.reason.code) || "error")',
  '    .sort();',
  '  const afterConcurrent = await first.storage.readDocument(created.id);',
  '  let rollbackCode = null;',
  '  try {',
  '    await first.storage.transactDocument(',
  '      created.id, afterConcurrent.revision, "browser-rollback", { operation: "rollback" },',
  '      (document) => {',
  '        const before = document.content;',
  '        document.content = before + " corrupt";',
  '        document.version += 1;',
  '        throw Object.assign(new Error("rollback"), { code: "TEST_ROLLBACK" });',
  '      },',
  '    );',
  '  } catch (error) {',
  '    rollbackCode = error && error.code;',
  '  }',
  '  const afterRollback = await first.storage.readDocument(created.id);',
  '  const reloaded = makeKernel();',
  '  const final = await reloaded.storage.readDocument(created.id);',
  '  return {',
  '    codes,',
  '    commentsAfterConcurrent: afterConcurrent.comments.length,',
  '    revisionAfterConcurrent: afterConcurrent.revision,',
  '    commentBody: afterConcurrent.comments[0].body,',
  '    anchor: afterConcurrent.comments[0].anchor,',
  '    rollbackCode,',
  '    contentAfterRollback: afterRollback.content,',
  '    versionAfterRollback: afterRollback.version,',
  '    revisionAfterRollback: afterRollback.revision,',
  '    reloadedCommentCount: final.comments.length,',
  '    reloadedCommentBody: final.comments[0].body,',
  '    reloadedRevision: final.revision,',
  '  };',
  '};',
].join('\n');

test(
  'real Chromium IndexedDB serializes competing comment writes and aborts failed mutations',
  { skip: chromeBinary ? false : 'Chrome unavailable', timeout: 120_000 },
  async () => {
    await withBrowserPage(entry, async (page) => {
      await until(
        () => page.evaluate('typeof window.__domainBrowserProbe === "function"'),
        'The IndexedDB probe did not load',
      );
      const result = (await page.evaluate('window.__domainBrowserProbe()')) as {
        codes: string[];
        commentsAfterConcurrent: number;
        revisionAfterConcurrent: number;
        commentBody: string;
        anchor: { from: number; to: number; version: number };
        rollbackCode: string | null;
        contentAfterRollback: string;
        versionAfterRollback: number;
        revisionAfterRollback: number;
        reloadedCommentCount: number;
        reloadedCommentBody: string;
        reloadedRevision: number;
      };
      assert.deepEqual(result.codes, ['VERSION_CONFLICT', 'ok']);
      assert.equal(result.commentsAfterConcurrent, 1);
      assert.equal(result.revisionAfterConcurrent, 1);
      assert.match(result.commentBody, /^(First|Second) browser comment$/u);
      assert.deepEqual(result.anchor, { from: 0, to: 3, version: 0 });
      assert.equal(result.rollbackCode, 'TEST_ROLLBACK');
      assert.equal(result.contentAfterRollback, 'abcdef');
      assert.equal(result.versionAfterRollback, 0);
      assert.equal(result.revisionAfterRollback, 1);
      assert.equal(result.reloadedCommentCount, 1);
      assert.equal(result.reloadedCommentBody, result.commentBody);
      assert.equal(result.reloadedRevision, 1);
    });
  },
);
