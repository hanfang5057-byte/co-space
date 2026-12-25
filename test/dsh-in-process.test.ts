import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDshLocalSpace } from '../adapters/dsh/server/local-space.ts';
import { imageFixtures } from './support/image-fixtures.ts';
import { buildDocumentExport } from '../packages/review-ui/src/document-export.ts';
import { unzipSync } from 'fflate';

test('DSH opens storage lazily, serves the in-process API and releases profile ownership', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-dsh-local-'));
  const home = path.join(root, 'profile');
  const runtime = createDshLocalSpace({
    home,
    prompt: async () => ({ accepted: true }),
    resolveTarget: async () => ({ sessionId: 'session-1', created: false }),
  });
  assert.deepEqual(await readdir(root), [], 'activation does not create the profile');
  const { kernel } = await runtime.ensure();
  const created = await kernel.createDocument({
    title: 'In process',
    operationId: 'create-one',
    baseTreeRevision: 0,
  });
  assert.equal((await kernel.readReviewDocument(created.id))?.title, 'In process');
  const comment = await kernel.createComment({
    docId: created.id,
    quote: 'In process',
    body: 'Please update',
    anchor: { from: 2, to: 12, version: 0 },
    operationId: 'comment-one',
  });
  const sent = await runtime.dispatchRaw('sendComments', {
    docId: created.id,
    commentIds: [comment.id],
    operationId: 'send-one',
    sessionId: 'session-1',
  });
  assert.equal(
    sent !== null && typeof sent === 'object' && 'status' in sent ? sent.status : undefined,
    'sent',
  );
  assert.equal((await kernel.readReviewDocument(created.id))?.comments[0]?.status, 'sent');
  const competing = createDshLocalSpace({ home });
  await assert.rejects(
    competing.ensure(),
    (error: unknown) =>
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'SERVICE_ALREADY_RUNNING',
  );
  await runtime.close();
  const replacement = createDshLocalSpace({ home });
  const replacementRuntime = await replacement.ensure();
  assert.equal((await replacementRuntime.kernel.readReviewDocument(created.id))?.id, created.id);
  await replacement.close();
  await rm(root, { recursive: true, force: true });
});

test('the lazy DSH service port reaches the real kernel without runtime method probing', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-dsh-tool-service-'));
  const home = path.join(root, 'profile');
  const runtime = createDshLocalSpace({ home });
  try {
    const created = await runtime.toolService.createDocument({
      content: '# Host chain\n\nbody',
      operationId: 'host-create',
    });
    const read = await runtime.toolService.readDocument(created.id);
    assert.ok(read);
    const { kernel } = await runtime.ensure();
    const start = read.content.indexOf('body');
    const comment = await kernel.createComment({
      docId: created.id,
      quote: 'body',
      body: 'Revise this',
      anchor: { from: start, to: start + 4, version: read.version },
      operationId: 'host-comment',
    });
    const proposed = await runtime.toolService.propose({
      docId: created.id,
      baseVersion: read.version,
      from: start,
      to: start + 4,
      expected: 'body',
      replacement: 'text',
      operationId: 'host-propose',
      commentId: comment.id,
    });
    assert.equal(proposed.suggestion.expected, 'body');
    assert.equal(
      (await runtime.toolService.listSuggestions(created.id, 'pending'))?.suggestions.length,
      1,
    );
    await kernel.saveInstructions({
      scope: 'document',
      docId: created.id,
      content: 'Keep it short',
      baseVersion: 0,
      operationId: 'host-instructions',
    });
    const collaboration = await runtime.toolService.readCollaboration(created.id);
    assert.equal(collaboration.document?.content, 'Keep it short');
    assert.equal((await runtime.toolService.getTreeSnapshot()).documents.length, 1);
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a real DSH profile persists image bytes across reopen and exports the referenced image', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-dsh-image-'));
  const home = path.join(root, 'profile');
  let runtime: ReturnType<typeof createDshLocalSpace> | null = createDshLocalSpace({ home });
  try {
    const { api, kernel } = await runtime.ensure();
    const doc = await kernel.createDocument({
      content: '# Image profile',
      operationId: 'create-dsh-image-doc',
    });
    const png = imageFixtures['image/png'];
    const image = await api.dispatch('saveImageAsset', {
      docId: doc.id,
      name: 'profile.png',
      dataBase64: png.base64,
    });
    await api.dispatch('updateDocument', {
      docId: doc.id,
      baseVersion: doc.version,
      content: `# Image profile\n\n![发布流程](${image.ref})`,
      operationId: 'edit-dsh-image-doc',
    });
    await runtime.close();
    runtime = null;

    runtime = createDshLocalSpace({ home });
    const reopened = await runtime.ensure();
    const read = await reopened.api.dispatch('readDocument', { docId: doc.id });
    assert.ok(read);
    assert.ok(read.content.includes(image.ref));
    const imageRead = await reopened.api.dispatch('readImageAsset', { id: image.id });
    assert.equal(imageRead?.base64, png.base64);
    for (const format of ['md', 'docx'] as const) {
      const exported = await buildDocumentExport({
        title: read.title,
        content: read.content,
        format,
        readImage: async (id) => {
          const asset = await reopened.api.dispatch('readImageAsset', { id });
          return asset
            ? {
                bytes: Uint8Array.from(Buffer.from(asset.base64, 'base64')),
                mimeType: asset.mimeType,
              }
            : null;
        },
      });
      const files = unzipSync(exported.bytes);
      const media = Object.entries(files).find(([name]) =>
        format === 'md' ? name === image.ref : name.startsWith('word/media/'),
      );
      assert.deepEqual(media?.[1], png.bytes);
    }
  } finally {
    if (runtime) await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test(
  'interrupted DSH acceptance only removes an owned and stopped profile',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { cleanDsh } = await import('../scripts/dsh-acceptance.mts');
    const { mkdir, writeFile } = await import('node:fs/promises');
    const base = await mkdtemp(path.join(os.tmpdir(), 'dsh-owner-'));
    t.after(() => rm(base, { recursive: true, force: true }));
    const dir = path.join(base, 'run'),
      home = dir + '.dsh',
      sha = 'a'.repeat(40);
    await mkdir(home, { mode: 0o700 });
    await writeFile(path.join(home, 'owner'), sha);
    assert.equal(cleanDsh(dir, 'b'.repeat(40)), 'owner_mismatch');
    await writeFile(path.join(home, 'host.pid'), String(process.pid));
    assert.equal(cleanDsh(dir, sha), 'host_busy');
    await rm(path.join(home, 'host.pid'));
    assert.equal(cleanDsh(dir, sha), 'cleaned');
    assert.equal(cleanDsh(dir, sha), 'absent');
  },
);
