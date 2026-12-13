import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const checker = path.resolve(import.meta.dirname, '../scripts/check-scope.mts');

test('module failures print a command that selects the same nested case', (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'cospace-check-scope-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(path.join(workspace, 'test'));
  const file = 'test/transport-http-change-stream.test.mjs';
  writeFileSync(
    path.join(workspace, file),
    `import { describe, it } from 'node:test';
describe('recovery', () => it("doesn't lose [updates]", () => { throw new Error('missing revision'); }));
describe('another stream', () => it("doesn't lose [updates]", () => { console.log('other stream ran'); }));
it('needs chromium', { skip: 'Chromium executable missing' }, () => {});`,
  );
  const execute = (...args: string[]) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, [checker, ...args], {
      cwd: workspace,
      encoding: 'utf8',
      env,
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  };

  const module = execute('scope', 'transport-http');
  assert.equal(module.status, 1, module.output);
  assert.match(module.output, /missing revision/);
  assert.match(module.output, /other stream ran/);
  assert.match(
    module.output,
    /Reproduce: npm run check:case -- .*test\/transport-http-change-stream\.test\.mjs/,
  );
  assert.match(module.output, /Reproduce:.*recovery .*lose \[updates\]/);

  const specific = execute('case', file, "recovery doesn't lose [updates]");
  assert.equal(specific.status, 1, specific.output);
  assert.match(specific.output, /missing revision/);
  assert.doesNotMatch(specific.output, /other stream ran/);

  const missing = execute('case', file, 'mispelled case');
  assert.notEqual(missing.status, 0, missing.output);
  assert.match(missing.output, /No runnable test matched/);

  const skipped = execute('case', file, 'needs chromium');
  assert.notEqual(skipped.status, 0, skipped.output);
  assert.match(skipped.output, /Chromium executable missing/);

  writeFileSync(
    path.join(workspace, 'test/space-review-send.test.mjs'),
    `import { test } from 'node:test'; test('sender', { skip: 'Chromium executable missing' }, () => {});`,
  );
  const required = execute('scope', 'sending');
  assert.equal(required.status, 1, required.output);
  assert.match(required.output, /Required module has 1 skipped or TODO tests/);
});
