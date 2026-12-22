import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applySuggestionDecision,
  canEditDocument,
  documentTitle,
  evaluateSuggestionBatch,
  findDocumentTitle,
  MAX_DOCUMENT_TITLE_LENGTH,
  normalizeDocumentContent,
  renameDocumentTitle,
} from '../index.ts';
import type { Suggestion, SuggestionDocumentState } from '../src/model.ts';

const code =
  (status: string): ((value: unknown) => boolean) =>
  (value) =>
    (value as { code?: unknown } | null)?.code === status;

const conflicted = (): SuggestionDocumentState & { suggestions: Suggestion[] } => ({
  id: 'doc-1',
  content: 'hello world',
  version: 3,
  suggestions: [
    {
      id: 's1',
      status: 'conflicted',
      baseVersion: 1,
      from: 0,
      to: 5,
      expected: 'hello',
      replacement: 'hi',
      order: 1,
    },
  ],
});

test('rename replaces only an explicit leading title', () => {
  assert.equal(
    renameDocumentTitle('# Old title\n\nBody stays\n', 'New title'),
    '# New title\n\nBody stays\n',
  );
  assert.equal(
    renameDocumentTitle('# Old\n\n# Another heading\n\nBody', 'New'),
    '# New\n\n# Another heading\n\nBody',
  );
  assert.equal(findDocumentTitle('# Old\n\nBody')?.title, 'Old');
});

test('rename adds a title without touching body sections, examples or code', () => {
  const sections = '## Section one\n\nText\n\n## Section two\n\nText';
  assert.equal(renameDocumentTitle(sections, 'New'), `# New\n\n${sections}`);
  const examples = 'Example:\n\n```md\n# Example heading\n## Another\n```\n';
  assert.equal(renameDocumentTitle(examples, 'New'), `# New\n\n${examples}`);
  const fencedFirst = '```sh\n# a shell comment\n```\n\nBody';
  assert.equal(renameDocumentTitle(fencedFirst, 'New'), `# New\n\n${fencedFirst}`);
  const plain = 'Just a paragraph\n\n## Section';
  assert.equal(renameDocumentTitle(plain, 'New'), `# New\n\n${plain}`);
});

test('rename preserves leading blank lines and CRLF line endings', () => {
  assert.equal(
    renameDocumentTitle('\n\n# Old\r\n\r\nBody\r\n', 'New'),
    '\n\n# New\r\n\r\nBody\r\n',
  );
  assert.equal(findDocumentTitle('\n\n## Section')?.title, undefined);
});

test('rename accepts the maximum title exactly and rejects a longer one', () => {
  const title = 'a'.repeat(MAX_DOCUMENT_TITLE_LENGTH);
  assert.equal(renameDocumentTitle('body', title), `# ${title}\n\nbody`);
  assert.throws(
    () => renameDocumentTitle('body', 'a'.repeat(MAX_DOCUMENT_TITLE_LENGTH + 1)),
    code('TITLE_TOO_LONG'),
  );
  assert.throws(
    () => normalizeDocumentContent({ title: 'a'.repeat(MAX_DOCUMENT_TITLE_LENGTH + 1) }),
    code('TITLE_TOO_LONG'),
  );
  assert.throws(() => renameDocumentTitle('body', '   '), code('INVALID_INPUT'));
});

test('legal plain-text names round-trip exactly through the Markdown heading', () => {
  for (const title of [
    'Q4_plan #1',
    'Report #',
    '*bold*',
    '`code`',
    '[link](https://x)',
    'emoji 😀',
  ]) {
    const content = renameDocumentTitle('Body\n\n## Section\n', title);
    assert.equal(findDocumentTitle(content)?.title, title);
    assert.equal(documentTitle(content), title);
    assert.ok(content.endsWith('Body\n\n## Section\n'));
  }
});

test('the title boundary counts Unicode code points and rejects line breaks', () => {
  const title = '😀'.repeat(MAX_DOCUMENT_TITLE_LENGTH);
  const content = renameDocumentTitle('body', title);
  assert.equal(findDocumentTitle(content)?.title, title);
  assert.equal(documentTitle(content), title);
  assert.throws(
    () => renameDocumentTitle('body', '😀'.repeat(MAX_DOCUMENT_TITLE_LENGTH + 1)),
    code('TITLE_TOO_LONG'),
  );
  assert.throws(() => renameDocumentTitle('body', 'First\nSecond'), code('TITLE_INVALID'));
  assert.throws(() => renameDocumentTitle('body', 'First\rSecond'), code('TITLE_INVALID'));
});

test('rejecting a conflicted suggestion closes it without changing the document', () => {
  const document = conflicted();
  assert.equal(canEditDocument(document), false);
  const result = applySuggestionDecision(document, {
    suggestionId: 's1',
    decision: 'reject',
  });
  assert.equal(result.status, 'rejected');
  assert.equal(document.content, 'hello world');
  assert.equal(document.version, 3);
  assert.equal(document.suggestions[0]!.status, 'rejected');
  assert.equal(canEditDocument(document), true);
});

test('accepting a conflicted suggestion still reports the conflict', () => {
  const document = conflicted();
  const result = applySuggestionDecision(document, {
    suggestionId: 's1',
    decision: 'accept',
  });
  assert.equal(result.status, 'conflicted');
  assert.equal(document.suggestions[0]!.status, 'conflicted');
});

test('a batch may close a conflicted suggestion and apply the remaining pending one', () => {
  const document = conflicted();
  document.suggestions.push({
    id: 's2',
    status: 'pending',
    baseVersion: 3,
    from: 6,
    to: 11,
    expected: 'world',
    replacement: 'there',
    order: 2,
  });
  const outcome = evaluateSuggestionBatch(document, [
    { docId: 'doc-1', suggestionId: 's1', decision: 'reject', operationId: 'op-1' },
    { docId: 'doc-1', suggestionId: 's2', decision: 'accept', operationId: 'op-2' },
  ]);
  assert.equal(outcome.document.content, 'hello there');
  assert.equal(outcome.document.version, 4);
  assert.equal(outcome.document.suggestions[0]!.status, 'rejected');
  assert.equal(outcome.document.suggestions[1]!.status, 'accepted');
});
