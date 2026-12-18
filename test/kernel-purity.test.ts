import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertKernelPurity } from '../scripts/lib/kernel-purity.mts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the kernel purity rule rejects its counterexamples', () => {
  const probes: [string, string][] = [
    ['node built-in', `import 'node:fs';`],
    ['computed import', `const specifier = 'node:fs'; void import(specifier);`],
    ['third-party module', `import { z } from 'zod';`],
    ['host global', `export const storage = window.localStorage;`],
    ['chrome global', `export const id = chrome.runtime.id;`],
  ];
  for (const [label, source] of probes)
    assert.throws(() => assertKernelPurity('probe.ts', source), label);
  // A relative and a workspace import stay allowed.
  assertKernelPurity('probe.ts', `import { x } from './x.ts'; import { y } from '@cospace/id';`);
});

test('the kernel type configuration rejects the document object', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'cospace-kernel-'));
  try {
    await writeFile(path.join(directory, 'probe.ts'), 'export const title = document.title;\n');
    await writeFile(
      path.join(directory, 'tsconfig.json'),
      `${JSON.stringify(
        {
          extends: path.join(root, 'packages/review-core/tsconfig.json'),
          include: [],
          files: ['probe.ts'],
        },
        null,
        2,
      )}\n`,
    );
    const result = spawnSync(
      process.execPath,
      [path.join(root, 'node_modules/typescript/bin/tsc'), '-p', directory],
      { encoding: 'utf8' },
    );
    assert.notEqual(result.status, 0, 'the kernel must not compile DOM access');
    assert.match(result.stdout + result.stderr, /Cannot find name 'document'/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
