import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDshLocalSpace } from '../adapters/dsh/server/local-space.ts';

test('DSH opens storage lazily, serves the in-process API and releases profile ownership', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-dsh-local-'));
  const home = path.join(root, 'profile');
  const runtime = createDshLocalSpace({
    home,
    prompt: async () => ({ accepted: true }),
    resolveTarget: async () => ({ sessionId: 'session-1', created: false }),
  });
  assert.deepEqual(await readdir(root), [], 'activation does not create the profile');
  const created = await runtime.kernel.createDocument({
    title: 'In process',
    operationId: 'create-one',
    baseTreeRevision: 0,
  });
  assert.equal((await runtime.kernel.readReviewDocument(created.id))?.title, 'In process');
  const comment = await runtime.kernel.createComment({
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
  assert.equal((await runtime.kernel.readReviewDocument(created.id))?.comments[0]?.status, 'sent');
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
  assert.equal((await replacement.kernel.readReviewDocument(created.id))?.id, created.id);
  await replacement.close();
  await rm(root, { recursive: true, force: true });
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
