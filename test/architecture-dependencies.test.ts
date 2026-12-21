import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createDependencyCheck } from '../scripts/lib/architecture-dependencies.mts';
import { verifyAdapterBoundaries } from '../scripts/verify-adapter-boundaries.mts';

const root = path.resolve(import.meta.dirname, '..');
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
    source: `import { hasKernelRows } from '../../packages/storage-sqlite/src/kernel-state.ts'; export const value = hasKernelRows;`,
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
