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
  const created = await runtime.space.createDocument({
    title: 'In process',
    operationId: 'create-one',
    baseTreeRevision: 0,
  });
  assert.equal((await runtime.space.readDocument(created.id))?.title, 'In process');
  const comment = await runtime.kernel.createComment({
    docId: created.id,
    quote: 'In process',
    body: 'Please update',
    anchor: { from: 2, to: 12, version: 0 },
    operationId: 'comment-one',
  });
  const sent = await runtime.dispatch('sendComments', {
    docId: created.id,
    commentIds: [comment.id],
    operationId: 'send-one',
    sessionId: 'session-1',
  });
  assert.equal(sent.status, 'sent');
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
  assert.equal((await replacement.space.readDocument(created.id))?.id, created.id);
  await replacement.close();
  await rm(root, { recursive: true, force: true });
});
