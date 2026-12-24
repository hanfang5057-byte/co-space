import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchReviewApi } from '../packages/host-api/src/index.ts';
import {
  FIRST_RUN_SAMPLE_LANGUAGES,
  ReviewKernel,
  firstRunSampleTemplate,
} from '../packages/review-core/index.ts';
import { SqliteReviewStorage } from '../packages/storage-sqlite/src/review-storage.ts';
import { IndexedDbReviewStorage } from '../packages/storage-indexeddb/index.ts';
import { createHarness, withBackends } from './support/storage.ts';

const codeOf = (error: unknown) =>
  error !== null && typeof error === 'object' && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined;

const initialized = async (
  kernel: Parameters<typeof dispatchReviewApi>[0],
  language: 'zh' | 'en',
  baseTreeRevision = 0,
) =>
  dispatchReviewApi(kernel, 'initializeFirstRunSample', {
    baseTreeRevision,
    language,
  });

withBackends(
  'first-run initialization creates one ordinary document with seven pending suggestions',
  async ({ kernel }) => {
    const created = await initialized(kernel, 'zh');
    assert.equal(created.treeRevision, 1);

    const tree = await dispatchReviewApi(kernel, 'getTreeSnapshot', {});
    assert.equal(tree.documents.length, 1);
    assert.equal(tree.documents[0]!.id, created.id);
    assert.equal(tree.documents[0]!.pending, 7);
    assert.equal(tree.nodes.length, 1);
    assert.equal(tree.nodes[0]!.kind, 'document');

    const document = await dispatchReviewApi(kernel, 'readDocument', { docId: created.id });
    assert.ok(document);
    assert.equal(document.title, '认识 CoSpace（示例）');
    assert.match(document.content, /这是一份用于体验的示例文档/);
    assert.match(document.content, /不是 AI 助手实时生成的/);
    assert.equal(document.suggestions.length, 7);
    assert.ok(document.suggestions.every((item) => item.status === 'pending'));
    assert.ok(document.suggestions.every((item) => item.author === 'sample'));
    assert.ok(document.suggestions.every((item) => item.explanation?.startsWith('预设示例：')));
  },
);

withBackends('duplicate first-run calls share one committed result', async ({ kernel }) => {
  const [first, second] = await Promise.all([initialized(kernel, 'zh'), initialized(kernel, 'zh')]);
  assert.equal(first.id, second.id);
  assert.equal((await kernel.listDocuments()).length, 1);
  assert.equal((await dispatchReviewApi(kernel, 'getTreeSnapshot', {})).documents[0]!.pending, 7);
});

withBackends(
  'a retry with another language cannot replace the first sample',
  async ({ kernel }) => {
    const first = await initialized(kernel, 'zh');
    const before = await dispatchReviewApi(kernel, 'readDocument', { docId: first.id });
    await assert.rejects(
      initialized(kernel, 'en'),
      (error: unknown) => codeOf(error) === 'OPERATION_ID_CONFLICT',
    );
    const after = await dispatchReviewApi(kernel, 'readDocument', { docId: first.id });
    assert.equal(after?.content, before?.content);
    assert.equal(after?.title, before?.title);
    assert.equal((await kernel.listDocuments()).length, 1);
  },
);

withBackends(
  'existing documents, folders and a cleared workspace are never seeded',
  async ({ kernel }) => {
    const mine = await dispatchReviewApi(kernel, 'createDocument', {
      content: '# My notes\n\nKeep this.',
      baseTreeRevision: 0,
      operationId: 'user-document',
    });
    const before = await dispatchReviewApi(kernel, 'readDocument', { docId: mine.id });
    const tree = await dispatchReviewApi(kernel, 'getTreeSnapshot', {});
    await assert.rejects(
      initialized(kernel, 'zh', tree.treeRevision),
      (error: unknown) => codeOf(error) === 'FIRST_RUN_SAMPLE_UNAVAILABLE',
    );
    assert.deepEqual(await dispatchReviewApi(kernel, 'readDocument', { docId: mine.id }), before);
    assert.equal((await kernel.listDocuments()).length, 1);
  },
);

withBackends('a used workspace that is empty again is not eligible', async ({ kernel }) => {
  const folder = await dispatchReviewApi(kernel, 'createFolder', {
    name: 'Temporary',
    baseTreeRevision: 0,
    operationId: 'user-folder',
  });
  await dispatchReviewApi(kernel, 'deleteFolder', {
    nodeId: folder.id,
    baseTreeRevision: 1,
    operationId: 'drop-folder',
  });
  const tree = await dispatchReviewApi(kernel, 'getTreeSnapshot', {});
  assert.equal(tree.documents.length, 0);
  assert.equal(tree.nodes.length, 0);
  assert.ok(tree.treeRevision > 0);
  await assert.rejects(
    initialized(kernel, 'zh', tree.treeRevision),
    (error: unknown) => codeOf(error) === 'FIRST_RUN_SAMPLE_UNAVAILABLE',
  );
  assert.equal((await kernel.listDocuments()).length, 0);
});

withBackends(
  'deleting the sample does not make the workspace eligible again',
  async ({ kernel }) => {
    const sample = await initialized(kernel, 'zh');
    const tree = await dispatchReviewApi(kernel, 'getTreeSnapshot', {});
    await dispatchReviewApi(kernel, 'deleteDocument', {
      docId: sample.id,
      baseTreeRevision: tree.treeRevision,
      operationId: 'delete-sample',
    });
    const empty = await dispatchReviewApi(kernel, 'getTreeSnapshot', {});
    assert.equal(empty.documents.length, 0);
    assert.equal(empty.nodes.length, 0);
    await assert.rejects(
      dispatchReviewApi(kernel, 'initializeFirstRunSample', {
        baseTreeRevision: empty.treeRevision,
        language: 'zh',
      }),
      (error: unknown) => codeOf(error) === 'OPERATION_EXPIRED',
    );
    assert.equal((await kernel.listDocuments()).length, 0);
  },
);

withBackends(
  'a concurrent user document and first-run sample cannot both commit',
  async ({ kernel }) => {
    const [sample, user] = await Promise.allSettled([
      initialized(kernel, 'zh'),
      dispatchReviewApi(kernel, 'createDocument', {
        content: '# My notes\n\nKeep this.',
        baseTreeRevision: 0,
        operationId: 'user-document-racing-first-run',
      }),
    ]);
    assert.equal([sample, user].filter((item) => item.status === 'fulfilled').length, 1);
    const rejected = [sample, user].find((item) => item.status === 'rejected');
    assert.ok(rejected && rejected.status === 'rejected');
    assert.equal(codeOf(rejected.reason), 'TREE_CONFLICT');
    assert.equal((await kernel.listDocuments()).length, 1);
  },
);

withBackends(
  'a sample remains an ordinary document for update and deletion',
  async ({ kernel }) => {
    const sample = await initialized(kernel, 'zh');
    let document = await dispatchReviewApi(kernel, 'readDocument', { docId: sample.id });
    assert.ok(document);
    for (const [index, item] of document.suggestions.entries()) {
      const result: { status: string } = await dispatchReviewApi(kernel, 'decide', {
        docId: sample.id,
        suggestionId: item.id,
        decision: 'reject',
        revision: document.revision,
        operationId: `reject-${index}`,
      });
      assert.equal(result.status, 'rejected');
      document = (await dispatchReviewApi(kernel, 'readDocument', { docId: sample.id }))!;
    }
    const saved = await dispatchReviewApi(kernel, 'updateDocument', {
      docId: sample.id,
      baseVersion: document.version,
      content: document.content + '\n\nMy own words.',
      operationId: 'edit-sample',
    });
    assert.ok(saved.version > document.version);
    assert.match((await kernel.readReviewDocument(sample.id))?.content ?? '', /My own words/);
  },
);

test('both authored templates work for every accept/reject combination', async () => {
  for (const language of FIRST_RUN_SAMPLE_LANGUAGES) {
    const template = firstRunSampleTemplate(language);
    assert.equal(template.suggestions.length, 7);
    for (let decisionMask = 0; decisionMask < 1 << 7; decisionMask += 1) {
      const storage = new SqliteReviewStorage(':memory:');
      try {
        const kernel = new ReviewKernel(storage);
        const sample = await initialized(kernel, language);
        let document = await dispatchReviewApi(kernel, 'readDocument', {
          docId: sample.id,
        });
        assert.ok(document);
        for (const [index, suggestion] of document.suggestions.entries()) {
          const result: { status: string } = await dispatchReviewApi(kernel, 'decide', {
            docId: sample.id,
            suggestionId: suggestion.id,
            decision: decisionMask & (1 << index) ? 'accept' : 'reject',
            revision: document.revision,
            operationId: `sample-${language}-${decisionMask}-${index}`,
          });
          assert.equal(result.status, decisionMask & (1 << index) ? 'accepted' : 'rejected');
          document = (await dispatchReviewApi(kernel, 'readDocument', {
            docId: sample.id,
          }))!;
        }
        assert.equal(document.suggestions.length, 0);
        let expected = template.content;
        const acceptedRanges = template.suggestions
          .map((item) => {
            const from = template.content.indexOf(item.quote);
            return { from, to: from + item.quote.length, replacement: item.replacement };
          })
          .sort((left, right) => right.from - left.from);
        acceptedRanges.forEach((range) => {
          const originalIndex = template.suggestions.findIndex(
            (item) => item.quote === template.content.slice(range.from, range.to),
          );
          if (decisionMask & (1 << originalIndex)) {
            expected = expected.slice(0, range.from) + range.replacement + expected.slice(range.to);
          }
        });
        assert.equal(document.content, expected);
      } finally {
        storage.close();
      }
    }
  }
});

test('a backup that includes the untouched sample can replace another untouched sample', async () => {
  const source = createHarness('IndexedDB');
  const target = createHarness('IndexedDB');
  const modified = createHarness('IndexedDB');
  try {
    const sourceStorage = source.harness.storage as IndexedDbReviewStorage;
    const targetStorage = target.harness.storage as IndexedDbReviewStorage;
    const modifiedStorage = modified.harness.storage as IndexedDbReviewStorage;
    const sourceSample = await initialized(source.harness.kernel, 'en');
    const sourceTree = await dispatchReviewApi(source.harness.kernel, 'getTreeSnapshot', {});
    await dispatchReviewApi(source.harness.kernel, 'createDocument', {
      content: '# My own document\n\nKeep me too.',
      baseTreeRevision: sourceTree.treeRevision,
      operationId: 'source-user-document',
    });
    const backup = await sourceStorage.exportBackupText();

    await initialized(target.harness.kernel, 'zh');
    const restored = await targetStorage.restoreBackupText(backup);
    assert.equal(restored.documents, 2);
    const restoredTitles = (await target.harness.kernel.listDocuments()).map((doc) => doc.title);
    assert.ok(restoredTitles.includes('Getting to know CoSpace (sample)'));
    assert.ok(restoredTitles.includes('My own document'));
    assert.equal(
      (await target.harness.kernel.readDocument(sourceSample.id))?.title,
      'Getting to know CoSpace (sample)',
    );

    const modifiedSample = await initialized(modified.harness.kernel, 'zh');
    const modifiedDocument = await dispatchReviewApi(modified.harness.kernel, 'readDocument', {
      docId: modifiedSample.id,
    });
    assert.ok(modifiedDocument);
    await dispatchReviewApi(modified.harness.kernel, 'decide', {
      docId: modifiedSample.id,
      suggestionId: modifiedDocument.suggestions[0]!.id,
      decision: 'reject',
      revision: modifiedDocument.revision,
      operationId: 'modify-target-sample',
    });
    const before = JSON.parse(await modifiedStorage.exportBackupText()).stores;
    await assert.rejects(
      modifiedStorage.restoreBackupText(backup),
      (error: unknown) => codeOf(error) === 'ALREADY_EXISTS',
    );
    assert.deepEqual(JSON.parse(await modifiedStorage.exportBackupText()).stores, before);
    assert.equal(
      (await modified.harness.kernel.readDocument(modifiedSample.id))?.content,
      modifiedDocument.content,
    );
  } finally {
    source.harness.close();
    source.dispose();
    target.harness.close();
    target.dispose();
    modified.harness.close();
    modified.dispose();
  }
});
