import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * `npm run set:dsh-floor` moves the supported DSH floor across the manifest, the
 * engine test constant, the changelog, and—at release preparation—the install
 * surfaces. These checks keep that
 * one-step edit honest: the tree must agree before and after it, and a wrong
 * input must never leave a half-written requirement behind.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts/set-dsh-floor.mts');

const run = (...args: string[]) =>
  spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
const read = (relative: string) => readFileSync(path.join(root, relative), 'utf8');

test('the supported DSH floor agrees across the manifest, the test, and the changelog', () => {
  const result = run('--check');
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});

test('a malformed version is refused before anything is written', () => {
  const manifest = read('adapters/dsh/package.json');
  for (const invalid of ['0.2', '^0.2.3', '0.2.3 || 1.0.0', 'latest', '']) {
    const result = run(invalid);
    assert.equal(result.status, 2, `expected a usage error for ${JSON.stringify(invalid)}`);
  }
  assert.equal(
    read('adapters/dsh/package.json'),
    manifest,
    'a refused floor change must not touch the manifest',
  );
});

test('a dry run reports the planned edits without writing them', () => {
  const files = [
    'adapters/dsh/package.json',
    'test/dsh-engine.test.ts',
    'README.md',
    'README.en.md',
    'adapters/dsh/README.md',
    'apps/site/copy.tsx',
    'CHANGELOG.md',
  ];
  const before = new Map(files.map((file) => [file, read(file)]));
  const result = run('0.9.9-alpha.1', '--dry-run');
  assert.equal(result.status, 0, result.stderr);
  // Read the current floor instead of hard-coding it, so a verified change does
  // not break this check on the next release.
  const current = JSON.parse(read('adapters/dsh/package.json')).engines.dsh.replace(/^>=/, '');
  assert.ok(result.stdout.includes(`DSH floor ${current} -> 0.9.9-alpha.1`), result.stdout);
  for (const file of files) {
    assert.equal(read(file), before.get(file), `--dry-run must not rewrite ${file}`);
  }
});

test('the released requirement stays an open lower bound, not a pinned version', () => {
  const manifest = JSON.parse(read('adapters/dsh/package.json'));
  assert.match(manifest.engines.dsh, /^>=\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
});
