import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CANDIDATE_DSH_README,
  candidateReadmeProblems,
  syncCandidateReadme,
} from '../scripts/lib/dsh-host-copy.mts';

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

test('candidate README host statements synchronize even when the manifest floor is current', (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'cospace-floor-copy-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  for (const relative of [
    'scripts/set-dsh-floor.mts',
    'scripts/lib/dsh-host-copy.mts',
    'adapters/dsh/package.json',
    'test/dsh-engine.test.ts',
    'CHANGELOG.md',
  ]) {
    mkdirSync(path.dirname(path.join(workspace, relative)), { recursive: true });
    copyFileSync(path.join(root, relative), path.join(workspace, relative));
  }
  const floor = JSON.parse(read('adapters/dsh/package.json')).engines.dsh.replace(/^>=/, '');
  const currentReadme = read(CANDIDATE_DSH_README);
  const staleReadme = syncCandidateReadme(currentReadme, '0.3.0-rc.1');
  assert.deepEqual(candidateReadmeProblems(staleReadme, floor), [
    `candidate README does not match DSH floor ${floor}`,
  ]);
  assert.equal(syncCandidateReadme(staleReadme, floor), currentReadme);
  writeFileSync(path.join(workspace, CANDIDATE_DSH_README), staleReadme);
  const publicCopy = new Map([
    ['README.md', 'published Chinese copy\n'],
    ['README.en.md', 'published English copy\n'],
    ['apps/site/copy.tsx', 'published site copy\n'],
  ]);
  for (const [relative, text] of publicCopy) {
    mkdirSync(path.dirname(path.join(workspace, relative)), { recursive: true });
    writeFileSync(path.join(workspace, relative), text, 'utf8');
  }

  const check = spawnSync(
    process.execPath,
    [path.join(workspace, 'scripts/set-dsh-floor.mts'), '--check'],
    { cwd: workspace, encoding: 'utf8' },
  );
  assert.notEqual(check.status, 0);
  assert.match(check.stdout + check.stderr, /adapters\/dsh\/README\.md/);

  const synced = spawnSync(
    process.execPath,
    [path.join(workspace, 'scripts/set-dsh-floor.mts'), floor],
    { cwd: workspace, encoding: 'utf8' },
  );
  assert.equal(synced.status, 0, synced.stderr);
  assert.equal(readFileSync(path.join(workspace, CANDIDATE_DSH_README), 'utf8'), currentReadme);
  for (const [relative, text] of publicCopy)
    assert.equal(
      readFileSync(path.join(workspace, relative), 'utf8'),
      text,
      `${relative} is public release copy and must not be rewritten by a candidate floor sync`,
    );
});

test('the package verifier rejects candidate README host statements that drift from engines.dsh', () => {
  assert.match(
    read('scripts/verify-dsh-package.mts'),
    /candidateReadmeProblems\(packageReadme, hostFloor\)/,
  );
});
