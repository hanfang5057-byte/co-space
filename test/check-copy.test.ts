import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { applyDrift, type DriftEntry, type Finding } from '../scripts/check-copy.mts';

const now = new Date('2026-12-11T00:00:00Z');

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    rule: 'site-base',
    file: 'README.md',
    line: 7,
    text: 'see https://example.github.io/',
    expected: 'https://cospace.hakov.cn',
    ...overrides,
  };
}

function entry(overrides: Partial<DriftEntry> = {}): DriftEntry {
  return {
    rule: 'site-base',
    file: 'README.md',
    expected: 'https://cospace.hakov.cn',
    reason: 'pending migration',
    owner: 'hanfang',
    expires: '2027-01-11',
    ...overrides,
  };
}

test('a reviewed entry suppresses every finding for its rule and file', () => {
  const problems = applyDrift([finding(), finding({ line: 9 })], [entry()], now);
  assert.deepEqual(problems, []);
});

test('an unexplained finding fails with its location', () => {
  const problems = applyDrift([finding()], [], now);
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? '', /\[site-base\] README\.md:7/);
});

test('an entry whose finding disappeared fails so the list only shrinks', () => {
  const problems = applyDrift([], [entry()], now);
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? '', /no longer matches/);
});

test('a match entry only suppresses findings containing that text', () => {
  const scoped = entry({ match: 'example.github.io' });
  assert.deepEqual(applyDrift([finding()], [scoped], now), []);
  const other = applyDrift([finding({ text: 'different line' })], [scoped], now);
  assert.equal(other.length, 2);
  assert.ok(other.some((problem) => problem.includes('README.md:7')));
  assert.ok(other.some((problem) => problem.includes('no longer matches')));
});

test('an expired entry fails', () => {
  const problems = applyDrift([finding()], [entry({ expires: '2026-12-10' })], now);
  assert.equal(problems.length, 1);
  assert.match(problems[0] ?? '', /expired on 2026-12-10/);
});
