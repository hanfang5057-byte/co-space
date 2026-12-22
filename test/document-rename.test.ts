import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_DOCUMENT_TITLE_LENGTH,
  findDocumentTitle,
  renameDocumentTitle,
} from '../packages/document-title/index.ts';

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

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHostApi } from '../packages/host-api/src/index.ts';
import { createServices } from './support/node-services.ts';

test('the real kernel updates the stored display title from the renamed content', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-rename-title-'));
  const services = createServices(home);
  const host = createHostApi({
    kernel: services.kernel,
    prompt: async () => ({ accepted: true }),
    resolveTarget: async () => ({ sessionId: 'session-1' }),
  });
  try {
    const created = await host.dispatch('createDocument', {
      title: 'Old title',
      operationId: 'rename-title-create',
    });
    const renamed = await host.dispatch('updateDocument', {
      docId: created.id,
      baseVersion: 0,
      content: '# Q4_plan #1\n\nBody stays\n',
      operationId: 'rename-title-update',
    });
    assert.equal(renamed.version, 1);
    const read = await host.dispatch('readDocument', { docId: created.id });
    assert.ok(read);
    assert.equal(read.title, 'Q4_plan #1');
    const list = await host.dispatch('listDocuments', {});
    assert.equal(list[0]?.title, 'Q4_plan #1');
  } finally {
    host.close();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});
