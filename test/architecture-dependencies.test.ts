import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDependencyCheck } from '../scripts/lib/architecture-dependencies.mts';
import { verifyAdapterBoundaries } from '../scripts/verify-adapter-boundaries.mts';

const root = path.resolve(import.meta.dirname, '..');
const checker = path.join(root, 'scripts/verify-adapter-boundaries.mts');
const core = 'packages/review-core/src';
const ui = 'packages/review-ui/src';
const valid = "export type { ReviewKernel } from '../index.ts';";

// Use distinct files so each diagnostic can be attributed to exactly one probe.
const imports = [
  ...[
    `import type { SpaceAdapter } from '../../review-ui/src/space-adapter.ts';`,
    `import { SpaceApp } from '../../review-ui/src/SpaceApp.tsx';`,
    `export type { SpaceAdapter } from '@cospace/review-ui/space-adapter.ts';`,
    `export type View = import('../../review-ui/src/space-adapter.ts').SpaceAdapter;`,
    `export const load = () => import('../../review-ui/src/SpaceApp.tsx');`,
    `import { SpaceApp } from '../../review-ui/src/SpaceApp.js';`,
    `import ui = require('../../review-ui/src/SpaceApp.tsx');`,
  ].map((source, index) => ({
    file: `${core}/architecture-probe-${index}.mts`,
    source,
    reason: /forbidden package @cospace\/review-ui/u,
  })),
  ...['import', 'require'].map((load) => ({
    file: `${ui}/architecture-${load}.mts`,
    source: `const specifier = '../../review-core/src/kernel.ts'; export const load = () => ${load}(specifier);`,
    reason: /module specifier must be a string literal/u,
  })),
  {
    file: `${ui}/architecture-private.mts`,
    source: `import type { ReviewKernel } from '../../review-core/src/kernel.ts';`,
    reason: /public entry point.*@cospace\/review-core/u,
  },
  {
    file: `${ui}/architecture-runtime.mts`,
    source: `import { ReviewKernel } from '@cospace/review-core';`,
    reason: /forbidden package @cospace\/review-core/u,
  },
  {
    file: `${ui}/architecture-transport.mts`,
    source: `import { HttpClient } from '../../transport-http/client.ts';`,
    reason: /forbidden package @cospace\/transport-http/u,
  },
  {
    file: 'apps/site/architecture-probe.ts',
    source: `import { SpaceService } from '../../packages/storage-sqlite/src/space-service.ts'; export const value = SpaceService;`,
    reason: /public entry point.*@cospace\/storage-sqlite/u,
  },
];

test('dependency rules check each import independently against the workspace policy', () => {
  const check = createDependencyCheck(root);
  check(`${core}/architecture-valid.mts`, valid);
  for (const { file, source, reason } of imports) {
    assert.throws(() => check(file, source), { name: 'AssertionError', message: reason }, source);
  }
});

test('the architecture command checks source dependencies before TypeScript erases them', async () => {
  const overlay = new Map<string, string>([[`${core}/architecture-valid.mts`, valid]]);
  const probes = [
    ...imports,
    {
      file: 'packages/transport-mcp/architecture-probe.ts',
      source: `export const host = 'DSH';`,
      reason: /crosses its host-neutral package boundary/u,
    },
  ];
  for (const { file, source } of probes) overlay.set(file, source);
  const { violations } = await verifyAdapterBoundaries(root, overlay);
  assert.equal(violations.length, probes.length, violations.join('\n'));
  for (const { file, reason } of probes) {
    const diagnostic = violations.find((line) => line.startsWith(file + ' '));
    assert.ok(diagnostic, `Missing violation for ${file}`);
    assert.match(diagnostic, reason);
  }
});

test('the architecture CLI exits non-zero for a boundary violation', (t) => {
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
  const probe = 'packages/transport-mcp/architecture-probe.ts';
  writeFileSync(path.join(workspace, probe), "export const host = 'DSH';\n");
  const env = { ...process.env };
  delete env.NODE_V8_COVERAGE;
  const run = spawnSync(process.execPath, [checker, '--root', workspace], {
    encoding: 'utf8',
    env,
  });
  assert.ifError(run.error);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(
    run.stderr,
    /packages\/transport-mcp\/architecture-probe\.ts crosses its host-neutral package boundary/u,
  );
});
