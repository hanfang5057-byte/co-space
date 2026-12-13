import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { prChecks } from '../scripts/check-pr-scope.mts';

test('PR paths select the affected high-risk checks', () => {
  assert.deepEqual(prChecks(['README.md', 'apps/site/Site.tsx']), {
    migration: false,
    sending: false,
    extension: false,
  });
  assert.deepEqual(prChecks(['packages/storage-sqlite/src/migrations/index.ts']), {
    migration: true,
    sending: false,
    extension: false,
  });
  assert.deepEqual(prChecks(['packages/host-api/src/index.ts']), {
    migration: false,
    sending: true,
    extension: true,
  });
  assert.deepEqual(
    prChecks(['test/profile-backup.test.ts', 'apps/cospace-companion/src/host.rs']),
    {
      migration: true,
      sending: false,
      extension: true,
    },
  );
  for (const path of [
    'packages/review-core/src/kernel.ts',
    'package-lock.json',
    'scripts/check-pr-scope.mts',
    '.github/workflows/ci.yml',
  ]) {
    assert.deepEqual(prChecks([path]), { migration: true, sending: true, extension: true }, path);
  }
});

test('a standalone change to the extension icon source selects the packaged extension E2E', () => {
  assert.deepEqual(prChecks(['assets/cospace-icon.svg']), {
    migration: false,
    sending: false,
    extension: true,
  });
});

test('PR risk checks run inside the required workspace check', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const workspace = /^  verify:\n([\s\S]*?)(?=^  \w+:\n)/mu.exec(workflow)?.[1];
  assert.ok(workspace);
  assert.match(workspace, /name: Verify workspace \(ubuntu-latest, Node 24\)/u);
  assert.match(workspace, /outputs\.migration == 'true'\s+run: npm run check:scope -- migration/u);
  assert.match(workspace, /outputs\.sending == 'true'\s+run: npm run check:scope -- sending/u);
  assert.match(
    workspace,
    /outputs\.extension == 'true'\s+uses: \.\/\.github\/actions\/companion-round-trip/u,
  );
  assert.match(workspace, /COSPACE_E2E_EXTENSION:.*\/extension-package/u);
  assert.match(workspace, /npm run check\s+env:\s+COSPACE_CHECK_COVERAGE: '1'/u);
});
