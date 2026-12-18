import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { prChecks } from '../scripts/check-pr-scope.mts';

test('PR paths only select the packaged extension end-to-end check', () => {
  assert.deepEqual(prChecks(['README.md', 'apps/site/Site.tsx']), { extension: false });
  assert.deepEqual(prChecks(['packages/storage-sqlite/src/migrations/index.ts']), {
    extension: false,
  });
  assert.deepEqual(prChecks(['packages/host-api/src/index.ts']), { extension: true });
  assert.deepEqual(
    prChecks(['test/profile-backup.test.ts', 'apps/cospace-companion/src/host.rs']),
    { extension: true },
  );
  for (const path of [
    'packages/review-core/src/kernel.ts',
    'package-lock.json',
    'scripts/check-pr-scope.mts',
    'scripts/lib/cdp-page.mts',
    '.github/workflows/ci.yml',
  ]) {
    assert.deepEqual(prChecks([path]), { extension: true }, path);
  }
});

test('the extension round trip is selected without duplicating workspace test scopes', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const workspace = /^  verify:\n([\s\S]*?)(?=^  \w+:\n)/mu.exec(workflow)?.[1];
  assert.ok(workspace);
  assert.match(workspace, /name: Verify workspace \(ubuntu-latest, Node 24\)/u);
  assert.doesNotMatch(
    workspace,
    /outputs\.(?:migration|sending)|check:scope -- (?:migration|sending)/u,
  );
  assert.doesNotMatch(workspace, /Generated files must match their sources/u);
  assert.match(
    workspace,
    /outputs\.extension == 'true'\s+uses: \.\/\.github\/actions\/companion-round-trip/u,
  );
  assert.match(workspace, /COSPACE_E2E_EXTENSION:.*\/extension-package/u);
  assert.match(workspace, /npm run check\s+env:\s+COSPACE_CHECK_COVERAGE: '1'/u);
});

test('packaged popup clipboard verification uses the installed browser before release acceptance', () => {
  const action = readFileSync(
    new URL('../.github/actions/companion-round-trip/action.yml', import.meta.url),
    'utf8',
  );
  const install = action.indexOf('COSPACE_E2E_CHROME=$chrome');
  const popup = action.indexOf(
    "npm run check:case -- test/browser-popup.test.ts 'packaged extension popup copies the complete install prompt with its real extension id'",
  );
  const gate = action.indexOf('check-scope.mts release extension');
  assert.ok(install >= 0 && install < popup && popup < gate);
  assert.match(action.slice(install, popup), /COSPACE_E2E_EXTENSION/u);
});
