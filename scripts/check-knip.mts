import { spawnSync } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const knipBinary = path.join(repositoryRoot, 'node_modules/knip/bin/knip.js');

/** Inputs whose disappearance would silently disable a product or contract scan. */
export const requiredInputs = [
  'adapters/dsh/index.ts',
  'adapters/dsh/client/index.tsx',
  'apps/browser-extension/background.ts',
  'apps/browser-extension/popup-entry.tsx',
  'apps/browser-extension/review-entry.tsx',
  'apps/browser-extension/preview-entry.tsx',
  'apps/browser-extension/mcp-entry.mts',
  'apps/browser-extension/native-host/host.mts',
  'apps/agent-co-space/bin/cospace-agent-space.ts',
  'apps/agent-co-space/native-host-sea-main.cjs',
  'apps/site/site-entry.tsx',
  'apps/site/privacy-entry.tsx',
  'apps/site/render-entry.tsx',
  'scripts/acceptance.mts',
  'scripts/agent/batch.mts',
  'scripts/companion-contract.mts',
  'test/fixtures/mcp-stdio-entry.ts',
  'test/fixtures/review-data.cts',
  'packages/agents/label.generated.ts',
  'packages/review-ui/src/agents.generated.ts',
  'apps/cospace-companion/contract/contract.json',
  'test/fixtures/rust-review-schema-v4.sql',
] as const;

type Classification = 'unused' | 'test-only' | 'public-candidate' | 'dynamic-candidate';

export interface KnipFinding {
  rule: string;
  path: string;
  symbol?: string;
  parent?: string;
  line?: number;
}

export interface Finding extends KnipFinding {
  classification: Classification;
  advisory: boolean;
  detectedIn: string[];
  references: string[];
  testReferences: string[];
  toolReferences: string[];
  indirectReferences: string[];
}

interface KnipSymbol {
  name: string;
  line?: number;
}

interface KnipIssue {
  file: string;
  dependencies: KnipSymbol[];
  devDependencies: KnipSymbol[];
  optionalPeerDependencies: KnipSymbol[];
  unlisted: KnipSymbol[];
  binaries: KnipSymbol[];
  unresolved: KnipSymbol[];
  exports: KnipSymbol[];
  nsExports: KnipSymbol[];
  types: KnipSymbol[];
  nsTypes: KnipSymbol[];
  enumMembers: Record<string, KnipSymbol[]>;
  classMembers: Record<string, KnipSymbol[]>;
  duplicates: KnipSymbol[][];
  catalog: KnipSymbol[];
}

interface KnipReport {
  files: string[];
  issues: KnipIssue[];
}

export interface KnipResult {
  schemaVersion: 1;
  tool: { name: 'knip'; version: string };
  requiredInputs: readonly string[];
  findings: Finding[];
  scans: {
    full: KnipReport;
    production: KnipReport;
    productionEntryExports: KnipReport;
  };
  summary: {
    full: number;
    production: number;
    total: number;
    unused: number;
    testOnly: number;
    publicCandidates: number;
    dynamicCandidates: number;
    manualReview: number;
    byRule: Record<string, number>;
  };
}

const dynamicRules = new Set([
  'unused-class-member',
  'unused-enum-member',
  'unused-namespace-member',
]);

type ScanMode = 'full' | 'production' | 'production-entry-exports';

type ArrayRuleField =
  | 'dependencies'
  | 'devDependencies'
  | 'optionalPeerDependencies'
  | 'unlisted'
  | 'binaries'
  | 'unresolved'
  | 'exports'
  | 'nsExports'
  | 'types'
  | 'nsTypes'
  | 'catalog';

const arrayRules: readonly [ArrayRuleField, string][] = [
  ['dependencies', 'unused-dependency'],
  ['devDependencies', 'unused-dev-dependency'],
  ['optionalPeerDependencies', 'unused-optional-peer-dependency'],
  ['unlisted', 'unlisted-dependency'],
  ['binaries', 'unused-binary'],
  ['unresolved', 'unresolved-import'],
  ['exports', 'unused-export'],
  ['nsExports', 'unused-namespace-export'],
  ['types', 'unused-type'],
  ['nsTypes', 'unused-namespace-type'],
  ['catalog', 'catalog-dependency'],
];

type MapRuleField = 'enumMembers' | 'classMembers';

const mapRules: readonly [MapRuleField, string][] = [
  ['enumMembers', 'unused-enum-member'],
  ['classMembers', 'unused-class-member'],
];

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`);
  return value;
}

function optionalNumber(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`${label} must be a non-negative integer`);
  return value;
}

function symbols(value: unknown, label: string): KnipSymbol[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((item, index) => {
    const entry = record(item, `${label}[${index}]`);
    return {
      name: string(entry.name, `${label}[${index}].name`),
      ...(entry.line === undefined
        ? {}
        : { line: optionalNumber(entry.line, `${label}[${index}].line`) }),
    };
  });
}

function symbolGroups(value: unknown, label: string): KnipSymbol[][] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((group, index) => {
    if (!Array.isArray(group)) throw new Error(`${label}[${index}] must be an array`);
    return symbols(group, `${label}[${index}]`);
  });
}

function symbolMap(value: unknown, label: string): Record<string, KnipSymbol[]> {
  if (value === undefined) return {};
  const entries = record(value, label);
  return Object.fromEntries(
    Object.entries(entries).map(([key, item]) => [key, symbols(item, `${label}.${key}`)]),
  );
}

function parseIssue(value: unknown, index: number): KnipIssue {
  const issue = record(value, `issues[${index}]`);
  const parsed: KnipIssue = {
    file: string(issue.file, `issues[${index}].file`),
    dependencies: symbols(issue.dependencies, `issues[${index}].dependencies`),
    devDependencies: symbols(issue.devDependencies, `issues[${index}].devDependencies`),
    optionalPeerDependencies: symbols(
      issue.optionalPeerDependencies,
      `issues[${index}].optionalPeerDependencies`,
    ),
    unlisted: symbols(issue.unlisted, `issues[${index}].unlisted`),
    binaries: symbols(issue.binaries, `issues[${index}].binaries`),
    unresolved: symbols(issue.unresolved, `issues[${index}].unresolved`),
    exports: symbols(issue.exports, `issues[${index}].exports`),
    nsExports: symbols(issue.nsExports, `issues[${index}].nsExports`),
    types: symbols(issue.types, `issues[${index}].types`),
    nsTypes: symbols(issue.nsTypes, `issues[${index}].nsTypes`),
    enumMembers: symbolMap(issue.enumMembers, `issues[${index}].enumMembers`),
    classMembers: symbolMap(issue.classMembers, `issues[${index}].classMembers`),
    duplicates: symbolGroups(issue.duplicates, `issues[${index}].duplicates`),
    catalog: symbols(issue.catalog, `issues[${index}].catalog`),
  };
  return parsed;
}

function parseReport(value: unknown, label: string): KnipReport {
  const report = record(value, label);
  if (!Array.isArray(report.files)) throw new Error(`${label}.files must be an array`);
  if (!Array.isArray(report.issues)) throw new Error(`${label}.issues must be an array`);
  return {
    files: report.files.map((file, index) => string(file, `${label}.files[${index}]`)),
    issues: report.issues.map((issue, index) => parseIssue(issue, index)),
  };
}

function scan(root: string, mode: ScanMode): KnipReport {
  if (!existsSync(knipBinary)) throw new Error('Knip is not installed; run npm ci');
  const args = ['--no-progress', '--reporter', 'json', '--no-exit-code'];
  if (mode !== 'full') args.push('--production');
  if (mode === 'production-entry-exports') args.push('--include-entry-exports');
  const result = spawnSync(process.execPath, [knipBinary, ...args], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new Error(`Knip ${mode} scan failed: ${result.error.message}`);
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout).trim().slice(0, 2000);
    throw new Error(
      `Knip ${mode} scan failed (exit ${result.status ?? 'unknown'})${detail ? `: ${detail}` : ''}`,
    );
  }
  if (!result.stdout.trim()) throw new Error(`Knip ${mode} scan returned no report`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(
      `Knip ${mode} scan returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return parseReport(parsed, `Knip ${mode} scan`);
}

function findings(report: KnipReport): KnipFinding[] {
  const result: KnipFinding[] = [];
  for (const file of report.files) result.push({ rule: 'unused-file', path: file });
  for (const issue of report.issues) {
    for (const [field, rule] of arrayRules) {
      for (const symbol of issue[field]) {
        result.push({
          rule,
          path: issue.file,
          symbol: symbol.name,
          ...(symbol.line === undefined ? {} : { line: symbol.line }),
        });
      }
    }
    for (const [field, rule] of mapRules) {
      for (const [parent, members] of Object.entries(issue[field])) {
        for (const symbol of members) {
          result.push({
            rule,
            path: issue.file,
            parent,
            symbol: symbol.name,
            ...(symbol.line === undefined ? {} : { line: symbol.line }),
          });
        }
      }
    }
    for (const group of issue.duplicates) {
      const first = group[0];
      if (!first) continue;
      result.push({
        rule: 'duplicate-export',
        path: issue.file,
        symbol: group.map((symbol) => symbol.name).join('|'),
        ...(first.line === undefined ? {} : { line: first.line }),
      });
    }
  }
  const unique = new Map<string, KnipFinding>();
  for (const finding of result) unique.set(key(finding), finding);
  return [...unique.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, item]) => item);
}

function key(finding: KnipFinding): string {
  return [finding.rule, finding.path, finding.parent ?? '', finding.symbol ?? ''].join('\u0000');
}

function normalize(file: string): string {
  return file.split(path.sep).join('/');
}

type ReferenceKind = 'test' | 'tool' | 'source';

interface ReferenceFile {
  content: string;
  kind: ReferenceKind;
}

const referencePatterns: readonly [ReferenceKind, string[]][] = [
  [
    'test',
    ['test/**/*.{ts,tsx,mts,cts,js,mjs,cjs}', 'packages/*/test/**/*.{ts,tsx,mts,cts,js,mjs,cjs}'],
  ],
  [
    'tool',
    [
      'scripts/**/*.{ts,mts,mjs}',
      'apps/*/scripts/**/*.{ts,mts,mjs}',
      'packages/*/scripts/**/*.{ts,mts,mjs}',
    ],
  ],
  [
    'source',
    [
      'src/**/*.{ts,tsx,mts,cts,js,mjs,cjs}',
      'apps/**/*.{ts,tsx,mts,cts,js,mjs,cjs}',
      'packages/**/*.{ts,tsx,mts,cts,js,mjs,cjs}',
      'adapters/**/*.{ts,tsx,mts,cts,js,mjs,cjs}',
    ],
  ],
];

function referenceFiles(root: string): Map<string, ReferenceFile> {
  const contents = new Map<string, ReferenceFile>();
  for (const [kind, patterns] of referencePatterns) {
    const files = globSync(patterns, {
      cwd: root,
      exclude: ['**/node_modules/**', '**/dist/**', '**/target/**'],
    }).map(normalize);
    for (const file of files) {
      if (contents.has(file)) continue;
      try {
        contents.set(file, { content: readFileSync(path.join(root, file), 'utf8'), kind });
      } catch {
        // A read failure here only loses a reference hint; Knip still reports the finding.
      }
    }
  }
  return contents;
}

function referencePattern(finding: KnipFinding): RegExp {
  if (finding.rule === 'unused-file') {
    return new RegExp(escapeRegExp(path.basename(finding.path)), 'u');
  }
  const text = finding.symbol ?? '';
  return new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(text)}(?![A-Za-z0-9_$])`, 'u');
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

interface References {
  references: string[];
  testReferences: string[];
  toolReferences: string[];
  indirectReferences: string[];
}

function importsFile(content: string, file: string, target: string): boolean {
  const pattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)["']([^"']+)["']/gu;
  const directory = path.posix.dirname(file);
  for (const match of content.matchAll(pattern)) {
    const specifier = match[1];
    if (!specifier || !specifier.startsWith('.')) continue;
    if (path.posix.normalize(path.posix.join(directory, specifier)) === target) return true;
  }
  return false;
}

function referencesFor(finding: KnipFinding, contents: Map<string, ReferenceFile>): References {
  const pattern = finding.rule === 'unused-file' ? undefined : referencePattern(finding);
  const testReferences: string[] = [];
  const toolReferences: string[] = [];
  const indirectReferences: string[] = [];
  for (const [file, entry] of contents) {
    if (file === finding.path) continue;
    const matched = pattern
      ? pattern.test(entry.content)
      : importsFile(entry.content, file, finding.path);
    if (!matched) continue;
    if (entry.kind === 'test') testReferences.push(file);
    else if (entry.kind === 'tool') toolReferences.push(file);
    else if (pattern === undefined) indirectReferences.push(file);
  }
  testReferences.sort();
  toolReferences.sort();
  indirectReferences.sort();
  return {
    references: [...testReferences, ...toolReferences, ...indirectReferences].sort(),
    testReferences,
    toolReferences,
    indirectReferences,
  };
}

/** Run the two Knip modes and classify the findings without changing source files. */
export function inspectKnip(
  root: string,
  { required = requiredInputs }: { required?: readonly string[] } = {},
): KnipResult {
  const missing = required.filter((file) => !existsSync(path.join(root, file)));
  if (missing.length) throw new Error(`Missing required Knip input(s): ${missing.join(', ')}`);
  const full = scan(root, 'full');
  const production = scan(root, 'production');
  const productionEntryExports = scan(root, 'production-entry-exports');
  const fullFindings = findings(full);
  const productionFindings = findings(production);
  const productionEntryFindings = findings(productionEntryExports);
  const fullMap = new Map(fullFindings.map((item) => [key(item), item]));
  const productionMap = new Map(productionFindings.map((item) => [key(item), item]));
  const productionEntryMap = new Map(productionEntryFindings.map((item) => [key(item), item]));
  const contents = referenceFiles(root);
  const combined = new Map<string, KnipFinding>();
  for (const item of [...fullFindings, ...productionFindings, ...productionEntryFindings])
    combined.set(key(item), item);
  const result: Finding[] = [];
  for (const [findingKey, finding] of combined) {
    const inFull = fullMap.has(findingKey);
    const inProduction = productionMap.has(findingKey);
    const inPublicEntry = productionEntryMap.has(findingKey);
    let classification: Classification;
    if (inProduction && !inFull) classification = 'test-only';
    else if (inPublicEntry && !inProduction && !inFull) classification = 'public-candidate';
    else if (dynamicRules.has(finding.rule)) classification = 'dynamic-candidate';
    else classification = 'unused';
    const detectedIn = [
      ...(inFull ? ['full'] : []),
      ...(inProduction ? ['production'] : []),
      ...(inPublicEntry && !inProduction ? ['production-entry-exports'] : []),
    ];
    const references: References =
      classification === 'test-only'
        ? referencesFor(finding, contents)
        : { references: [], testReferences: [], toolReferences: [], indirectReferences: [] };
    result.push({
      ...finding,
      classification,
      advisory: classification === 'public-candidate' || dynamicRules.has(finding.rule),
      detectedIn,
      ...references,
    });
  }
  result.sort(
    (left, right) =>
      left.classification.localeCompare(right.classification) ||
      left.path.localeCompare(right.path) ||
      (left.symbol ?? '').localeCompare(right.symbol ?? '') ||
      left.rule.localeCompare(right.rule),
  );
  const byRule: Record<string, number> = {};
  for (const finding of result) byRule[finding.rule] = (byRule[finding.rule] ?? 0) + 1;
  const count = (classification: Classification) =>
    result.filter((finding) => finding.classification === classification).length;
  const knipPackage = JSON.parse(
    readFileSync(path.join(repositoryRoot, 'node_modules/knip/package.json'), 'utf8'),
  ) as { version?: unknown };
  if (typeof knipPackage.version !== 'string') throw new Error('Cannot read the Knip version');
  return {
    schemaVersion: 1,
    tool: { name: 'knip', version: knipPackage.version },
    requiredInputs: required,
    findings: result,
    scans: { full, production, productionEntryExports },
    summary: {
      full: fullFindings.length,
      production: productionFindings.length,
      total: result.length,
      unused: count('unused'),
      testOnly: count('test-only'),
      publicCandidates: count('public-candidate'),
      dynamicCandidates: count('dynamic-candidate'),
      manualReview: result.filter((finding) => finding.advisory).length,
      byRule,
    },
  };
}

function printReport(result: KnipResult): void {
  console.log(
    `Knip ${result.tool.version}: full=${result.summary.full}, production=${result.summary.production}, unique=${result.summary.total}, manual-review=${result.summary.manualReview}`,
  );
  const headings: readonly [Classification, string][] = [
    ['unused', 'Unused in all scanned code'],
    ['test-only', 'Referenced only by tests or development tooling'],
    ['public-candidate', 'Public entry exports for manual verification'],
    ['dynamic-candidate', 'Dynamic class/enum/namespace members for manual verification'],
  ];
  for (const [classification, heading] of headings) {
    const items = result.findings.filter((finding) => finding.classification === classification);
    console.log(`${heading}: ${items.length}`);
    for (const finding of items) {
      const location = `${finding.path}${finding.line === undefined ? '' : `:${finding.line}`}`;
      const symbol = finding.symbol
        ? `${finding.parent ? `${finding.parent}.` : ''}${finding.symbol}`
        : '';
      const groups = [
        finding.testReferences.length ? `tests: ${finding.testReferences.join(', ')}` : '',
        finding.toolReferences.length ? `tooling: ${finding.toolReferences.join(', ')}` : '',
        finding.indirectReferences.length
          ? `indirect: ${finding.indirectReferences.join(', ')}`
          : '',
      ].filter(Boolean);
      const references = groups.length
        ? ` (${groups.join('; ')})`
        : classification === 'test-only'
          ? ' (reference sources unknown)'
          : '';
      const manual = finding.advisory ? ' [manual review]' : '';
      console.log(
        `  ${location} ${finding.rule}${symbol ? ` ${symbol}` : ''}${references}${manual}`,
      );
    }
  }
  console.log('Report-only: findings do not fail. Missing inputs or scan errors exit 1.');
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    let root = repositoryRoot;
    let json = false;
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (arg === '--json') json = true;
      else if (arg === '--root') {
        const value = args[index + 1];
        if (!value || value.startsWith('--')) throw new Error('--root needs a directory');
        root = path.resolve(value);
        index += 1;
      } else throw new Error(`Unknown argument: ${arg}`);
    }
    const result = inspectKnip(root);
    if (json) console.log(JSON.stringify(result, null, 2));
    else printReport(result);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
