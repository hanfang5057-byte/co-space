import test from 'node:test';
import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { planBackupRestore } from '../packages/review-ui/src/profile-backup.ts';

const part = (name: string, text: string) => new File([text], name, { type: 'application/json' });

test('a single selected file restores as one backup', async () => {
  const plan = await planBackupRestore([
    part('cospace-browser-backup-2026-12-13.json', '{"format":"x"}'),
  ]);
  assert.deepEqual(plan, { kind: 'single', text: '{"format":"x"}' });
});

test('selected parts are sorted by name and keep their manifest', async () => {
  const plan = await planBackupRestore([
    part('b.part02-of-02.json', 'second'),
    part('a.part01-of-02.json', 'first'),
    part('cospace-browser-backup-2026-12-13.manifest.json', '{"parts":2}'),
  ]);
  assert.deepEqual(plan, {
    kind: 'parts',
    parts: ['first', 'second'],
    manifestText: '{"parts":2}',
  });
});

test('parts without a manifest still restore through the join path', async () => {
  const plan = await planBackupRestore([
    part('b.part02-of-02.json', 'second'),
    part('a.part01-of-02.json', 'first'),
  ]);
  assert.deepEqual(plan, { kind: 'parts', parts: ['first', 'second'] });
});

test('two manifests or a manifest without parts are refused', async () => {
  await assert.rejects(
    () =>
      planBackupRestore([
        part('a.part01-of-01.json', 'payload'),
        part('one.manifest.json', '{}'),
        part('two.manifest.json', '{}'),
      ]),
    { code: 'INVALID_INPUT' },
  );
  await assert.rejects(() => planBackupRestore([part('one.manifest.json', '{}')]), {
    code: 'INVALID_INPUT',
  });
  await assert.rejects(() => planBackupRestore([]), { code: 'INVALID_INPUT' });
});
