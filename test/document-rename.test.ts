import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DOCUMENT_TITLE_LENGTH,
  findDocumentTitle,
  renameDocumentTitle,
} from '../packages/review-ui/src/document-rename.ts';

test('the review UI previews the same title-only rename as the core rule', () => {
  const body = 'Body\n\n```md\n# Example heading\n```';
  assert.equal(renameDocumentTitle(`# Old\n\n${body}`, 'New'), `# New\n\n${body}`);
  assert.equal(renameDocumentTitle(body, 'New'), `# New\n\n${body}`);
  assert.equal(renameDocumentTitle('## Section\n\nText', 'New'), '# New\n\n## Section\n\nText');
  assert.equal(findDocumentTitle('## Section\n\nText'), null);
});

test('the review UI rejects overlong titles instead of truncating them', () => {
  const title = 'x'.repeat(MAX_DOCUMENT_TITLE_LENGTH);
  assert.equal(renameDocumentTitle('body', title), `# ${title}\n\nbody`);
  assert.throws(
    () => renameDocumentTitle('body', `${title}x`),
    (error: unknown) => (error as { code?: string }).code === 'TITLE_TOO_LONG',
  );
});
