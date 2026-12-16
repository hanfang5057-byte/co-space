import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { linkedIssueNumber } from '../scripts/agent/approval.mts';

const cli = fileURLToPath(new URL('../scripts/agent/approval.mts', import.meta.url));

const input = (overrides: Record<string, unknown> = {}) => ({
  baseRefName: 'dev',
  body: 'Closes #42',
  files: [{ path: 'packages/review-core/src/kernel.ts' }],
  labels: [{ name: 'agent:pr-open' }],
  author: { login: 'cospace-issue-agent[bot]' },
  title: 'Fix',
  additions: 1,
  deletions: 0,
  headRefOid: 'a'.repeat(40),
  baseRefOid: 'b'.repeat(40),
  ...overrides,
});

test('the approval gate accepts exactly one linked issue', () => {
  assert.equal(linkedIssueNumber('Closes #42'), 42);
  assert.equal(linkedIssueNumber('Closes #42\nFixes #42'), 42);
  assert.equal(linkedIssueNumber('Closes #42\nFixes #43'), null);
  assert.equal(linkedIssueNumber('No issue here.'), null);
  assert.equal(linkedIssueNumber('```\nCloses #99\n```'), null);
});

test('the approval CLI classifies protected paths and issue risk labels', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'approval-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'pr.json');
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

  writeFileSync(file, JSON.stringify(input({ files: [{ path: 'AGENTS.md' }] })));
  const protectedRun = run(file);
  assert.equal(protectedRun.status, 0, protectedRun.stderr);
  assert.equal(protectedRun.stdout.trim(), 'true');

  const queued = ['agent:batch', 'agent:review'].map((name) => ({ name }));
  writeFileSync(file, JSON.stringify(input({ files: [{ path: 'AGENTS.md' }], labels: queued })));
  assert.equal(run(file).stdout.trim(), 'true');

  writeFileSync(
    file,
    JSON.stringify(input({ issueLabels: ['area:infra', 'risk:high'], body: 'Closes #42' })),
  );
  assert.equal(run(file).stdout.trim(), 'true');

  writeFileSync(file, JSON.stringify(input({ issueLabels: ['risk:low'] })));
  assert.equal(run(file).stdout.trim(), 'false');

  writeFileSync(file, JSON.stringify(input({ body: 'No closing issue.' })));
  const issueRun = run('--issue', file);
  assert.equal(issueRun.status, 0);
  assert.equal(issueRun.stdout, '');
  writeFileSync(file, JSON.stringify(input({ body: 'Closes #1\nFixes #2' })));
  assert.equal(run('--issue', file).status, 2);

  writeFileSync(file, JSON.stringify(input()));
  const issue = run('--issue', file);
  assert.equal(issue.status, 0, issue.stderr);
  assert.equal(issue.stdout.trim(), '42');

  writeFileSync(file, '{');
  const invalid = run(file);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /agent-approval:/u);
});

test('the approval CLI classifies native reviewer mode from the PR author', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'approval-native-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'pr.json');
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  writeFileSync(file, JSON.stringify(input()));
  assert.equal(run('--native', file).stdout.trim(), 'true');
  writeFileSync(file, JSON.stringify(input({ author: { login: 'hanfang5057-byte' } })));
  assert.equal(run('--native', file).stdout.trim(), 'false');
});
