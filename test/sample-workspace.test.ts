import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SAMPLE_LANGUAGES,
  createSampleWorkspace,
  sampleDocumentTemplate,
  sampleLanguageFromLocale,
} from '../packages/sample-workspace/src/index.ts';

test('the sample follows the host-selected language', () => {
  assert.equal(sampleLanguageFromLocale('zh'), 'zh');
  assert.equal(sampleLanguageFromLocale('zh-CN'), 'zh');
  assert.equal(sampleLanguageFromLocale('en-US'), 'en');
  assert.notEqual(
    sampleDocumentTemplate('zh').content,
    sampleDocumentTemplate('en').content,
    'both languages use their own authored document',
  );
});

test('every language ships the same complete review practice', async () => {
  for (const language of SAMPLE_LANGUAGES) {
    const template = sampleDocumentTemplate(language);
    const workspace = await createSampleWorkspace(template);
    const document = await workspace.request('readDocument', { docId: workspace.docId });

    assert.ok(document, `${language} sample document is missing`);
    assert.equal(document.content, template.content);
    assert.equal(document.suggestions.length, 7, `${language} must offer several decisions`);
    assert.equal(
      new Set(document.suggestions.map((item) => item.id)).size,
      document.suggestions.length,
    );
    assert.ok(
      document.suggestions.every((item) => item.status === 'pending'),
      'the sample starts with undecided proposals',
    );
    assert.ok(
      document.suggestions.every((item) => item.author === 'sample'),
      'pre-set suggestions are not attributed to a live assistant',
    );

    const ranges = template.suggestions
      .map((item) => ({
        from: document.content.indexOf(item.quote),
        to: document.content.indexOf(item.quote) + item.quote.length,
      }))
      .sort((left, right) => left.from - right.from);
    assert.ok(ranges.every((range) => range.from >= 0));
    for (let index = 1; index < ranges.length; index += 1) {
      assert.ok(ranges[index]!.from >= ranges[index - 1]!.to, `${language} suggestions overlap`);
    }
    for (const suggestion of template.suggestions) {
      assert.ok(document.content.includes(suggestion.quote), `${language} anchor is missing`);
      assert.notEqual(suggestion.replacement, suggestion.quote);
      assert.ok(suggestion.explanation.trim().length > 0);
    }
  }
});

test('the sample accepts and rejects independently through the normal review rules', async () => {
  for (const language of SAMPLE_LANGUAGES) {
    const template = sampleDocumentTemplate(language);
    const count = template.suggestions.length;
    for (let decisions = 0; decisions < 1 << count; decisions += 1) {
      const workspace = await createSampleWorkspace(template);
      let document = await workspace.request('readDocument', { docId: workspace.docId });
      assert.ok(document);
      const ids = document.suggestions.map((item) => item.id);

      for (let index = 0; index < count; index += 1) {
        const accepted = (decisions & (1 << index)) !== 0;
        const result: { status: string } = await workspace.request('decide', {
          docId: workspace.docId,
          suggestionId: ids[index]!,
          decision: accepted ? 'accept' : 'reject',
          revision: document.revision!,
          operationId: `sample-test-${decisions}-${index}`,
        });
        assert.equal(result.status, accepted ? 'accepted' : 'rejected');
        document = (await workspace.request('readDocument', {
          docId: workspace.docId,
        }))!;
        assert.ok(document);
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
        if ((decisions & (1 << originalIndex)) !== 0) {
          expected = expected.slice(0, range.from) + range.replacement + expected.slice(range.to);
        }
      });
      assert.equal(document.content, expected, `${language} combined decisions are wrong`);
    }
  }
});

test('deleting a sample document expires operations tied to it', async () => {
  const template = sampleDocumentTemplate('zh');
  const workspace = await createSampleWorkspace(template);
  const initial = await workspace.request('readDocument', { docId: workspace.docId });
  assert.ok(initial);
  const request = {
    docId: workspace.docId,
    suggestionId: initial.suggestions[0]!.id,
    decision: 'accept' as const,
    revision: initial.revision!,
    operationId: 'sample-expiring-decision',
  };
  assert.equal((await workspace.request('decide', request)).status, 'accepted');
  const tree = await workspace.request('getTreeSnapshot', {});
  await workspace.request('deleteDocument', {
    docId: workspace.docId,
    baseTreeRevision: tree.treeRevision,
    operationId: 'sample-delete-document',
  });
  await assert.rejects(
    workspace.request('decide', request),
    (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      (error as { code?: unknown }).code === 'OPERATION_EXPIRED',
  );
});
