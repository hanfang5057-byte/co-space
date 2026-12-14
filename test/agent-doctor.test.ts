import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnose, tempStatus } from '../scripts/agent/doctor.mts';

function fixture(fail = '', error = '') {
  return (bin: string, ...args: string[]) => {
    const key = args[0] === '--version' ? bin : args[0];
    const out =
      key === 'remote'
        ? 'git@github.com:hanfang5057-byte/co-space.git'
        : key === 'repo'
          ? 'hanfang5057-byte/co-space'
          : bin === 'rustc'
            ? 'rustc 1.85.0'
            : '[]';
    return { ok: key !== fail, error: key === fail ? error : '', out };
  };
}
test('healthy empty queue is distinct from missing tools or a bad checkout', () => {
  const report = diagnose([], fixture(), '22.22.2', true, 'ok');
  assert.equal(report.blocked, false);
  assert.ok(report.checks.some((c) => c.name === 'empty'));
  for (const key of [
    'gh',
    'git',
    'npm',
    'remote',
    'rev-parse',
    'scripts/agent/labels.mts',
    'scripts/agent/batch.mts',
  ]) {
    assert.equal(diagnose([], fixture(key), '22.22.2', true, 'ok').blocked, true);
  }
  assert.ok(diagnose([], fixture(), '22.22.1', true, 'ok').blocked);
});
test('authentication and network errors are actionable and redacted', () => {
  for (const [error, match] of [
    ['HTTP 401', 'credentials'],
    ['dial tcp', 'network'],
  ] as const) {
    const result = diagnose(
      [],
      fixture('api', error + ' secret /Users/private'),
      '24.0.0',
      true,
      'ok',
    );
    assert.ok(result.blocked);
    assert.ok(JSON.stringify(result).includes(match));
    assert.doesNotMatch(JSON.stringify(result), /secret|private|empty/u);
  }
});
test('macOS temporary alias and missing host tools only block relevant scopes', () => {
  const check = (args: string[]) => diagnose(args, fixture('rustc'), '24.0.0', false, 'alias');
  assert.equal(check([]).blocked, false);
  assert.match(JSON.stringify(check([])), /realpath/u);
  for (const scope of ['--install', '--dsh', '--companion']) assert.ok(check([scope]).blocked);
});
test('detects a real temporary symlink and rejects unrelated remotes', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'doctor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const alias = join(root, 'alias');
  symlinkSync(root, alias, 'junction');
  assert.equal(tempStatus(alias), 'alias');
  const report = diagnose(
    [],
    (bin, ...args) =>
      args[0] === 'remote'
        ? { ok: true, out: 'https://github.com/other/co-space.git', error: '' }
        : fixture()(bin, ...args),
    '24.0.0',
    true,
    'ok',
  );
  assert.ok(report.blocked);
  assert.ok(!report.checks.some((c) => c.name === 'authentication'));
});
