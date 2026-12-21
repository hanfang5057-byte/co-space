import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ResidueScannerError,
  evaluateLocal,
  evaluatePullRequest,
  loadBaseBaseline,
  parseBaseline,
  PROTECTED_RESIDUE_PATHS,
  collectResidue,
  knipFindings,
  parseKnipReport,
  readUsageFiles,
  type ResidueFinding,
} from '../scripts/check-residue.mts';

const finding = (overrides: Partial<ResidueFinding> = {}): ResidueFinding => ({
  rule: 'css',
  path: 'packages/review-ui/src/space.css',
  symbol: 'old-class',
  kind: 'blocking',
  evidence: 'No static production consumer found',
  ...overrides,
});
const entry = (value: ResidueFinding = finding()) => ({
  rule: value.rule,
  path: value.path,
  symbol: value.symbol,
  reason: 'historical cleanup pending',
  tracking: '#173',
});

test('local residue gate rejects new findings and forces resolved baseline entries to shrink', () => {
  const current = finding();
  const baseline = parseBaseline({ format: 1, entries: [entry(current)] });
  const pass = evaluateLocal([current, finding({ kind: 'warning', symbol: 'dynamic' })], baseline);
  assert.equal(pass.ok, true);
  assert.equal(pass.retained.length, 1);
  assert.equal(pass.warnings.length, 1);

  const added = evaluateLocal([current, finding({ symbol: 'new-class' })], baseline);
  assert.equal(added.ok, false);
  assert.match(added.problems[0] ?? '', /new css.*new-class/);

  const stale = evaluateLocal([], baseline);
  assert.equal(stale.ok, false);
  assert.match(stale.problems[0] ?? '', /resolved-baseline.*old-class/);

  const replacement = evaluateLocal([finding({ symbol: 'replacement' })], baseline);
  assert.equal(replacement.ok, false);
  assert.equal(replacement.problems.length, 2);
});

test('PR residue gate compares the trusted target baseline and rejects expansion or stale entries', () => {
  const old = finding();
  const base = parseBaseline({ format: 1, entries: [entry(old)] });
  assert.equal(evaluatePullRequest([old], base, base).ok, true);

  const shrunk = evaluatePullRequest([], parseBaseline({ format: 1, entries: [] }), base);
  assert.equal(shrunk.ok, true);
  assert.equal(shrunk.removed.length, 1);

  const stale = evaluatePullRequest([], base, base);
  assert.equal(stale.ok, false);
  assert.match(stale.problems[0] ?? '', /resolved-baseline/);

  const added = finding({ symbol: 'new-class' });
  const expanded = parseBaseline({ format: 1, entries: [entry(old), entry(added)] });
  const hidden = evaluatePullRequest([old, added], expanded, base);
  assert.equal(hidden.ok, false);
  assert.ok(hidden.problems.some((problem) => problem.includes('baseline-expanded')));
  assert.ok(hidden.problems.some((problem) => problem.includes('new css')));

  const missing = evaluatePullRequest([old], parseBaseline({ format: 1, entries: [] }), base);
  assert.equal(missing.ok, false);
  assert.ok(missing.problems.some((problem) => problem.includes('baseline-missing')));
});

test('baseline validation rejects duplicate, unsafe and unreviewed entries', () => {
  assert.throws(
    () => parseBaseline({ format: 1, entries: [entry(), entry()] }),
    /baseline repeats/,
  );
  assert.throws(
    () => parseBaseline({ format: 1, entries: [{ ...entry(), path: '../secret' }] }),
    /safe relative path/,
  );
  assert.throws(
    () => parseBaseline({ format: 1, entries: [{ ...entry(), reason: '' }] }),
    /reason must be a non-empty string/,
  );
  assert.throws(
    () => parseBaseline({ format: 1, entries: [{ ...entry(), tracking: 'later' }] }),
    /tracking must name an issue/,
  );
});

test('scanner errors and missing base revisions fail closed separately', (t) => {
  const empty = mkdtempSync(path.join(tmpdir(), 'residue-empty-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  assert.throws(
    () => collectResidue(empty),
    (error: unknown) => error instanceof ResidueScannerError && /missing_entry/.test(error.message),
  );
  assert.throws(
    () => loadBaseBaseline(process.cwd(), 'missing'),
    (error: unknown) =>
      error instanceof ResidueScannerError && error.message === 'missing_base_sha',
  );
  assert.throws(
    () => loadBaseBaseline(process.cwd(), '0'.repeat(40)),
    (error: unknown) =>
      error instanceof ResidueScannerError && /base_baseline_unavailable/.test(error.message),
  );
});

test('protected residue inputs and discovery stay explicit', () => {
  for (const file of [
    'scripts/check-residue.mts',
    'scripts/residue-baseline.json',
    'scripts/check-ui-usage.mts',
    'knip.json',
    'package.json',
    '.github/workflows/ci.yml',
  ])
    assert.ok(PROTECTED_RESIDUE_PATHS.includes(file as (typeof PROTECTED_RESIDUE_PATHS)[number]));
});

test('Knip reports reject nonzero status and malformed findings instead of treating them as empty', (t) => {
  const fixture = (script: string) => {
    const directory = mkdtempSync(path.join(tmpdir(), 'residue-knip-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    mkdirSync(path.join(directory, 'node_modules/knip/bin'), { recursive: true });
    writeFileSync(path.join(directory, 'node_modules/knip/bin/knip.js'), script);
    return directory;
  };
  const valid = '{"files":[],"issues":[]}';
  assert.throws(
    () =>
      knipFindings(fixture(`process.stdout.write(${JSON.stringify(valid)}); process.exit(1);\n`)),
    (error: unknown) =>
      error instanceof ResidueScannerError && error.message === 'knip_scan_failed',
  );
  assert.throws(
    () => knipFindings(fixture('process.stdout.write("{broken json"); process.exit(0);\n')),
    (error: unknown) =>
      error instanceof ResidueScannerError && error.message === 'knip_invalid_json',
  );
  for (const malformed of [
    '{"files":[],"issues":[null]}',
    '{"files":[],"issues":[{"file":123}]}',
    '{"files":[""],"issues":[]}',
    '{"files":[],"issues":[{"file":"a.ts","exports":[null]}]}',
    '{"files":[],"issues":[{"file":"a.ts","dependencies":[{"bad":true}]}]}',
    '{"files":[],"issues":[{"file":"a.ts","classMembers":{"Owner":[null]}}]}',
  ]) {
    assert.throws(
      () => parseKnipReport(JSON.parse(malformed)),
      (error: unknown) =>
        error instanceof ResidueScannerError && error.message === 'knip_invalid_report',
      malformed,
    );
    assert.throws(
      () =>
        knipFindings(
          fixture(`process.stdout.write(${JSON.stringify(malformed)}); process.exit(0);\n`),
        ),
      (error: unknown) =>
        error instanceof ResidueScannerError && error.message === 'knip_invalid_report',
      malformed,
    );
  }
});

test('a scan with catalogs but zero actual production files fails closed', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'residue-empty-usage-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const root of [
    'packages/review-ui/src',
    'apps/browser-extension',
    'adapters/dsh',
    'apps/site',
  ])
    mkdirSync(path.join(directory, root), { recursive: true });
  for (const locale of ['review', 'extension']) {
    mkdirSync(path.join(directory, 'packages/locales', locale), { recursive: true });
    writeFileSync(path.join(directory, 'packages/locales', locale, 'en.json'), '{}');
  }
  assert.throws(
    () => readUsageFiles(directory),
    (error: unknown) =>
      error instanceof ResidueScannerError && error.message === 'scan_returned_zero_files',
  );
});

test('CODEOWNERS protects every residue gate input', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const rules = readFileSync(path.join(root, '.github/CODEOWNERS'), 'utf8')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const [pattern, ...owners] = line.split(/\s+/u);
      const anchored = pattern!.startsWith('/');
      const directory = pattern!.endsWith('/');
      const source = pattern!
        .replace(/^\//u, '')
        .replace(/\/$/u, '')
        .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
        .replace(/\*\*/gu, '.*')
        .replace(/\*/gu, '[^/]*')
        .replace(/\?/gu, '[^/]');
      const suffix = directory ? '/.*' : '(?:/.*)?';
      return {
        matcher: new RegExp(`^${anchored ? '' : '(?:.*/)?'}${source}${suffix}$`, 'u'),
        owners,
      };
    });
  for (const protectedPath of PROTECTED_RESIDUE_PATHS) {
    const matching = rules.filter((rule) => rule.matcher.test(protectedPath));
    assert.ok(matching.length > 0, `${protectedPath} has no CODEOWNERS rule`);
    assert.deepEqual(
      matching.at(-1)?.owners,
      ['@hanfang5057-byte'],
      `${protectedPath} loses its owner to a later rule`,
    );
  }
});
