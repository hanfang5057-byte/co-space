import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const checker = path.join(root, 'scripts/verify-adapter-boundaries.mts');

test('the architecture command checks source dependencies before TypeScript erases them', (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'cospace-boundaries-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  for (const entry of ['package.json', 'tsconfig.json', 'packages', 'adapters', 'apps']) {
    cpSync(path.join(root, entry), path.join(workspace, entry), {
      recursive: true,
      filter: (source) =>
        !['node_modules', 'dist', 'target', 'desktop'].includes(path.basename(source)),
    });
  }
  symlinkSync(path.join(root, 'node_modules'), path.join(workspace, 'node_modules'), 'junction');

  const probe = 'packages/review-core/src/architecture-probe.mts';
  const verify = (source: string, file = probe) => {
    writeFileSync(path.join(workspace, file), source);
    const run = spawnSync(process.execPath, [checker, '--root', workspace], { encoding: 'utf8' });
    rmSync(path.join(workspace, file));
    assert.ifError(run.error);
    return { status: run.status, output: run.stdout + run.stderr };
  };

  const valid = verify(`export type { ReviewKernel } from '../index.ts';`);
  assert.equal(valid.status, 0, valid.output);

  for (const source of [
    `import type { SpaceAdapter } from '../../review-ui/src/space-adapter.ts';`,
    `import { SpaceApp } from '../../review-ui/src/SpaceApp.tsx';`,
    `export type { SpaceAdapter } from '@cospace/review-ui/space-adapter.ts';`,
    `export type View = import('../../review-ui/src/space-adapter.ts').SpaceAdapter;`,
    `export const load = () => import('../../review-ui/src/SpaceApp.tsx');`,
    `import { SpaceApp } from '../../review-ui/src/SpaceApp.js';`,
    `import ui = require('../../review-ui/src/SpaceApp.tsx');`,
  ]) {
    const run = verify(source);
    assert.equal(run.status, 1, source);
    assert.match(run.output, /packages\/review-core\/src\/architecture-probe\.mts/);
    assert.match(run.output, /review-ui/);
  }

  for (const load of ['import', 'require']) {
    const run = verify(
      `const specifier = '../../review-core/src/kernel.ts'; export const load = () => ${load}(specifier);`,
      'packages/review-ui/src/architecture-probe.mts',
    );
    assert.equal(run.status, 1, run.output);
    assert.match(run.output, /module specifier must be a string literal/);
  }

  const privateImport = verify(
    `import type { ReviewKernel } from '../../review-core/src/kernel.ts';`,
    'packages/review-ui/src/architecture-probe.mts',
  );
  assert.equal(privateImport.status, 1, privateImport.output);
  assert.match(privateImport.output, /public entry point.*@cospace\/review-core/);

  const runtimeImport = verify(
    `import { ReviewKernel } from '@cospace/review-core';`,
    'packages/review-ui/src/architecture-probe.mts',
  );
  assert.equal(runtimeImport.status, 1, runtimeImport.output);
  assert.match(runtimeImport.output, /forbidden package @cospace\/review-core/);

  // The dependency graph owns import paths; host-name and legacy checks must
  // keep rejecting the same sources without duplicating those import rules.
  const transportImport = verify(
    `import { HttpClient } from '../../transport-http/client.ts';`,
    'packages/review-ui/src/architecture-probe.mts',
  );
  assert.equal(transportImport.status, 1, transportImport.output);
  assert.match(transportImport.output, /forbidden package @cospace\/transport-http/);

  const legacyStorage = verify(
    `import { SpaceService } from '../../packages/storage-sqlite/src/space-service.ts'; export const value = SpaceService;`,
    'apps/site/architecture-probe.ts',
  );
  assert.equal(legacyStorage.status, 1, legacyStorage.output);
  assert.match(legacyStorage.output, /public entry point.*@cospace\/storage-sqlite/);

  const hostName = verify(
    `export const host = 'DSH';`,
    'packages/transport-mcp/architecture-probe.ts',
  );
  assert.equal(hostName.status, 1, hostName.output);
  assert.match(hostName.output, /crosses its host-neutral package boundary/);
});
