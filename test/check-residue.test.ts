import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ResidueScannerError,
  collectResidue,
  evaluateResidue,
  findTestOnlyExports,
  knipFindings,
  parseKnipReport,
  PROTECTED_RESIDUE_PATHS,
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

const knipFixture = (t: { after: (fn: () => void) => void }, script: string) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'residue-knip-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(path.join(directory, 'node_modules/knip/bin'), { recursive: true });
  writeFileSync(path.join(directory, 'node_modules/knip/bin/knip.js'), script);
  return directory;
};

test('strict residue evaluation rejects new blocking findings and keeps warnings advisory', () => {
  const failed = evaluateResidue([finding(), finding({ kind: 'warning', symbol: 'dynamic' })]);
  assert.equal(failed.ok, false);
  assert.match(failed.problems[0] ?? '', /new css.*old-class/);
  assert.equal(failed.warnings.length, 1);

  const passed = evaluateResidue([finding({ kind: 'warning' })]);
  assert.equal(passed.ok, true);
  assert.equal(passed.problems.length, 0);
  assert.equal(passed.warnings.length, 1);
});

test('the cleared historical residue baseline file is gone', () => {
  assert.equal(existsSync(new URL('../scripts/residue-baseline.json', import.meta.url)), false);
});

test('isolated Knip fixture blocks orphan exports and dependencies with locations', (t) => {
  const report = JSON.stringify({
    files: [],
    issues: [
      {
        file: 'packages/review-ui/src/orphan.ts',
        dependencies: [{ name: 'left-pad', line: 2 }],
        exports: [{ name: 'orphanExport', line: 1 }],
      },
    ],
  });
  const directory = knipFixture(
    t,
    `process.stdout.write(${JSON.stringify(report)}); process.exit(0);\n`,
  );
  const findings = knipFindings(directory).sort((left, right) =>
    `${left.rule}:${left.symbol}`.localeCompare(`${right.rule}:${right.symbol}`),
  );
  assert.deepEqual(
    findings.map((item) => [item.rule, item.path, item.symbol, item.kind, item.line]),
    [
      ['dependency', 'packages/review-ui/src/orphan.ts', 'left-pad', 'blocking', 2],
      ['export', 'packages/review-ui/src/orphan.ts', 'orphanExport', 'blocking', 1],
    ],
  );
  assert.equal(evaluateResidue(findings).ok, false);
});

test('isolated fixture classifies test-only references as advisory warnings', () => {
  const findings = findTestOnlyExports(
    new Map([
      [
        'packages/review-ui/src/feature.ts',
        'export function onlyInTests() { return 1; }\nexport function orphanWithoutConsumer() { return 2; }',
      ],
      ['test/feature.test.ts', 'onlyInTests();'],
    ]),
  );
  assert.deepEqual(
    findings.map((item) => [item.rule, item.path, item.symbol, item.kind]),
    [['test-only-export', 'packages/review-ui/src/feature.ts', 'onlyInTests', 'warning']],
  );
  assert.equal(evaluateResidue(findings).ok, true);
});

test('scanner errors fail closed on missing expected entries', (t) => {
  const empty = mkdtempSync(path.join(tmpdir(), 'residue-empty-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  assert.throws(
    () => collectResidue(empty),
    (error: unknown) => error instanceof ResidueScannerError && /missing_entry/.test(error.message),
  );
});

test('protected residue inputs and discovery stay explicit', () => {
  for (const file of [
    'scripts/check-residue.mts',
    'scripts/check-ui-usage.mts',
    'knip.json',
    'package.json',
    '.github/workflows/ci.yml',
  ])
    assert.ok(PROTECTED_RESIDUE_PATHS.includes(file as (typeof PROTECTED_RESIDUE_PATHS)[number]));
});

test('Knip reports reject nonzero status and malformed findings instead of treating them as empty', (t) => {
  const valid = '{"files":[],"issues":[]}';
  assert.throws(
    () =>
      knipFindings(
        knipFixture(t, `process.stdout.write(${JSON.stringify(valid)}); process.exit(1);\n`),
      ),
    (error: unknown) =>
      error instanceof ResidueScannerError && error.message === 'knip_scan_failed',
  );
  assert.throws(
    () => knipFindings(knipFixture(t, 'process.stdout.write("{broken json"); process.exit(0);\n')),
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
          knipFixture(t, `process.stdout.write(${JSON.stringify(malformed)}); process.exit(0);\n`),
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
