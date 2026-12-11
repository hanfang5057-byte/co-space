import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SpaceService } from '../packages/storage-sqlite/src/space-service.ts';
import { createDshLocalSpace } from '../adapters/dsh/server/local-space.ts';

test('a workbench blocked by an old layout repairs itself, keeps a backup, and reopens', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-repair-'));
  const home = path.join(root, 'profile');
  try {
    const legacy = new SpaceService(home);
    const created = legacy.createDocument({
      id: 'legacy-doc',
      title: 'Legacy document',
      operationId: 'legacy-create',
    });
    legacy.close();

    const runtime = createDshLocalSpace({ home });
    await assert.rejects(
      runtime.ensure(),
      (error: unknown) =>
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'DATA_LAYOUT_MIGRATION_REQUIRED',
      'the workbench stays blocked until the user asks for the conversion',
    );

    const repaired = await runtime.dispatch('repairStorage', {});
    assert.equal(repaired.status, 'migrated');
    assert.equal(repaired.documents, 1);
    assert.ok(repaired.backup, 'the pre-conversion database is retained');
    assert.ok((await readdir(home)).includes(repaired.backup));

    assert.equal(
      (await runtime.space.readDocument(created.id))?.title,
      'Legacy document',
      'the same document is readable after the conversion',
    );
    assert.equal(
      (await runtime.dispatch('repairStorage', {})).status,
      'already-open',
      'a second request finds the service open instead of converting again',
    );
    await runtime.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('repair reports a missing database instead of creating an empty profile', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-repair-empty-'));
  const home = path.join(root, 'profile');
  try {
    const runtime = createDshLocalSpace({ home });
    await assert.rejects(
      runtime.dispatch('repairStorage', {}),
      (error: unknown) =>
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'DATA_LAYOUT_MISMATCH',
    );
    assert.deepEqual(await readdir(root), [], 'a failed repair leaves no profile behind');
    await runtime.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
