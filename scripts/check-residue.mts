/**
 * Report code residue against a reviewed, shrink-only baseline.
 *
 * `scanUsage` supplies CSS class and bilingual key findings. Knip supplies
 * unused files, exports, dependencies and class members. Current blocking
 * findings must be recorded in `scripts/residue-baseline.json`; PR runs also
 * require the target branch baseline and reject baseline expansion, equal-size
 * replacement and stale entries for already resolved findings.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { scanUsage } from './check-ui-usage.mts';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BASELINE = 'scripts/residue-baseline.json';
const EXPECTED_ENTRIES = [
  'adapters/dsh/index.ts',
  'adapters/dsh/client/index.tsx',
  'apps/browser-extension/background.ts',
  'apps/browser-extension/popup-entry.tsx',
  'apps/browser-extension/review-entry.tsx',
  'apps/browser-extension/preview-entry.tsx',
  'apps/browser-extension/native-host-config.ts',
  'apps/site/site-entry.tsx',
  'apps/site/index.html',
  'apps/site/render-entry.tsx',
  'install/install.sh',
  'install/install.ps1',
  'scripts/check-scope.mts',
  'scripts/build-site.mts',
  'scripts/build-companion-assets.mts',
] as const;
export const PROTECTED_RESIDUE_PATHS = [
  'scripts/check-residue.mts',
  'scripts/residue-baseline.json',
  'scripts/check-ui-usage.mts',
  'knip.json',
  'package.json',
  '.github/workflows/ci.yml',
] as const;
const USAGE_ROOTS = [
  'packages/review-ui/src',
  'apps/browser-extension',
  'adapters/dsh',
  'apps/site',
];

export interface ResidueFinding {
  readonly rule: string;
  readonly path: string;
  readonly symbol: string;
  readonly kind: 'blocking' | 'warning';
  readonly evidence: string;
  readonly line?: number;
}

export interface BaselineEntry {
  readonly rule: string;
  readonly path: string;
  readonly symbol: string;
  readonly reason: string;
  readonly tracking: string;
}

export interface ResidueBaseline {
  readonly format: 1;
  readonly entries: readonly BaselineEntry[];
}

export class ResidueScannerError extends Error {}

export const residueKey = (finding: Pick<ResidueFinding, 'rule' | 'path' | 'symbol'>) =>
  `${finding.rule}|${finding.path}|${finding.symbol}`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Parse and validate a reviewed baseline before it can suppress anything. */
export function parseBaseline(value: unknown): ResidueBaseline {
  if (!isRecord(value) || value.format !== 1 || !Array.isArray(value.entries))
    throw new Error('baseline must be { "format": 1, "entries": [ ... ] }');
  const seen = new Set<string>();
  const entries: BaselineEntry[] = [];
  for (const [index, raw] of value.entries.entries()) {
    if (!isRecord(raw)) throw new Error(`baseline entry ${index} must be an object`);
    for (const field of ['rule', 'path', 'symbol', 'reason', 'tracking'] as const) {
      if (typeof raw[field] !== 'string' || raw[field].length === 0)
        throw new Error(`baseline entry ${index}.${field} must be a non-empty string`);
    }
    const entry = raw as unknown as BaselineEntry;
    if (!/^[a-z0-9-]+$/u.test(entry.rule))
      throw new Error(`baseline entry ${index}.rule is invalid`);
    if (path.isAbsolute(entry.path) || entry.path.split('/').includes('..'))
      throw new Error(`baseline entry ${index}.path must be a safe relative path`);
    if (!/^#[0-9]+$/u.test(entry.tracking))
      throw new Error(`baseline entry ${index}.tracking must name an issue such as #176`);
    const key = residueKey(entry);
    if (seen.has(key)) throw new Error(`baseline repeats ${key}`);
    seen.add(key);
    entries.push({ ...entry });
  }
  return { format: 1, entries };
}

function isProduction(pathname: string): boolean {
  return (
    USAGE_ROOTS.some((root) => pathname.startsWith(root + '/')) &&
    !/(^|\/)(tests?|fixtures|dist|node_modules|scripts|_locales)\/|\.(test|spec|generated)\./.test(
      pathname,
    )
  );
}

export function readUsageFiles(root: string): Map<string, string> {
  const files = new Map<string, string>();
  let scannedFiles = 0;
  for (const folder of USAGE_ROOTS) {
    const absolute = path.join(root, folder);
    if (!existsSync(absolute) || !statSync(absolute).isDirectory())
      throw new ResidueScannerError(`missing_scan_root:${folder}`);
    let entries: string[];
    try {
      entries = readdirSync(absolute, { recursive: true, encoding: 'utf8' });
    } catch {
      throw new ResidueScannerError(`scan_root_unreadable:${folder}`);
    }
    for (const entry of entries) {
      const relative = `${folder}/${entry.split(path.sep).join('/')}`;
      if (isProduction(relative) && /\.(css|html|[cm]?[jt]sx?|json)$/u.test(relative)) {
        files.set(relative, readFileSync(path.join(root, relative), 'utf8'));
        scannedFiles += 1;
      }
    }
  }
  if (scannedFiles === 0) throw new ResidueScannerError('scan_returned_zero_files');
  for (const rule of ['review', 'extension'] as const) {
    const relative = `packages/locales/${rule}/en.json`;
    try {
      files.set(relative, readFileSync(path.join(root, relative), 'utf8'));
    } catch {
      throw new ResidueScannerError(`missing_scan_catalog:${relative}`);
    }
  }
  return files;
}

function checkEntries(root: string): void {
  for (const entry of EXPECTED_ENTRIES) {
    if (!existsSync(path.join(root, entry)))
      throw new ResidueScannerError(`missing_entry:${entry}`);
  }
}

interface KnipItem {
  readonly name: string;
  readonly line?: number;
}

interface KnipIssue {
  readonly file: string;
  readonly dependencies: readonly KnipItem[];
  readonly devDependencies: readonly KnipItem[];
  readonly optionalPeerDependencies: readonly KnipItem[];
  readonly unlisted: readonly KnipItem[];
  readonly binaries: readonly KnipItem[];
  readonly unresolved: readonly KnipItem[];
  readonly exports: readonly KnipItem[];
  readonly types: readonly KnipItem[];
  readonly classMembers: Readonly<Record<string, readonly KnipItem[]>>;
}

export interface KnipReport {
  readonly files: readonly string[];
  readonly issues: readonly KnipIssue[];
}

function invalidKnipReport(): ResidueScannerError {
  return new ResidueScannerError('knip_invalid_report');
}

function parseKnipItem(value: unknown): KnipItem {
  if (!isRecord(value) || typeof value.name !== 'string' || value.name.length === 0)
    throw invalidKnipReport();
  if (value.line !== undefined && (typeof value.line !== 'number' || !Number.isFinite(value.line)))
    throw invalidKnipReport();
  return {
    name: value.name,
    ...(typeof value.line === 'number' ? { line: value.line } : {}),
  };
}

function parseKnipItems(value: unknown): KnipItem[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalidKnipReport();
  return value.map(parseKnipItem);
}

/** Validate the complete Knip JSON reporter contract before consuming findings. */
export function parseKnipReport(value: unknown): KnipReport {
  if (!isRecord(value) || !Array.isArray(value.files) || !Array.isArray(value.issues))
    throw invalidKnipReport();
  const files = value.files.map((file) => {
    if (typeof file !== 'string' || file.length === 0) throw invalidKnipReport();
    return file;
  });
  const issues = value.issues.map((issue): KnipIssue => {
    if (!isRecord(issue) || typeof issue.file !== 'string' || issue.file.length === 0)
      throw invalidKnipReport();
    let classMembers: Record<string, KnipItem[]> = {};
    if (issue.classMembers !== undefined) {
      if (!isRecord(issue.classMembers)) throw invalidKnipReport();
      classMembers = Object.fromEntries(
        Object.entries(issue.classMembers).map(([owner, members]) => {
          if (owner.length === 0) throw invalidKnipReport();
          return [owner, parseKnipItems(members)];
        }),
      );
    }
    return {
      file: issue.file,
      dependencies: parseKnipItems(issue.dependencies),
      devDependencies: parseKnipItems(issue.devDependencies),
      optionalPeerDependencies: parseKnipItems(issue.optionalPeerDependencies),
      unlisted: parseKnipItems(issue.unlisted),
      binaries: parseKnipItems(issue.binaries),
      unresolved: parseKnipItems(issue.unresolved),
      exports: parseKnipItems(issue.exports),
      types: parseKnipItems(issue.types),
      classMembers,
    };
  });
  return { files, issues };
}

export function knipFindings(root: string): ResidueFinding[] {
  const cli = path.join(root, 'node_modules/knip/bin/knip.js');
  if (!existsSync(cli)) throw new ResidueScannerError('knip_unavailable');
  const result = spawnSync(process.execPath, [cli, '--reporter', 'json', '--no-exit-code'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw new ResidueScannerError('knip_scan_failed');
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new ResidueScannerError('knip_invalid_json');
  }
  const output = parseKnipReport(parsed);
  const findings: ResidueFinding[] = [];
  for (const file of output.files)
    findings.push({
      rule: 'knip-file',
      path: file,
      symbol: file,
      kind: 'blocking',
      evidence: 'Unused file reported by Knip',
    });
  for (const issue of output.issues) {
    const file = issue.file;
    const push = (rule: string, symbol: string, kind: ResidueFinding['kind'], line?: number) =>
      findings.push({
        rule,
        path: file,
        symbol,
        kind,
        evidence: `Knip ${rule} in ${file}${line ? `:${line}` : ''}`,
        ...(line ? { line } : {}),
      });
    for (const field of [
      'dependencies',
      'devDependencies',
      'optionalPeerDependencies',
      'unresolved',
      'unlisted',
      'binaries',
    ] as const) {
      for (const item of issue[field]) {
        const rule =
          field === 'dependencies'
            ? 'dependency'
            : field === 'devDependencies'
              ? 'dev-dependency'
              : field === 'unlisted'
                ? 'unlisted-dependency'
                : field === 'binaries'
                  ? 'unlisted-binary'
                  : field;
        const kind: ResidueFinding['kind'] =
          field === 'dependencies' ||
          field === 'devDependencies' ||
          field === 'optionalPeerDependencies'
            ? 'blocking'
            : 'warning';
        push(rule, item.name, kind, item.line);
      }
    }
    for (const field of ['exports', 'types'] as const) {
      for (const item of issue[field]) {
        push(
          field === 'exports' ? 'export' : 'type-export',
          item.name,
          field === 'exports' ? 'blocking' : 'warning',
          item.line,
        );
      }
    }
    for (const [owner, members] of Object.entries(issue.classMembers)) {
      for (const member of members) {
        push('class-member', `${owner}.${member.name}`, 'warning', member.line);
      }
    }
  }
  return findings;
}

function exportedNames(source: string, file: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  const add = (node: ts.Node | undefined) => {
    if (node && ts.isIdentifier(node)) names.push(node.text);
  };
  const visit = (node: ts.Node) => {
    const exported =
      ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
    if (exported) {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isEnumDeclaration(node)
      )
        add(node.name);
      else if (ts.isVariableStatement(node))
        for (const declaration of node.declarationList.declarations)
          if (ts.isIdentifier(declaration.name)) names.push(declaration.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return names;
}

/** Advisory detection of production exports whose only external consumer is tests. */
export function findTestOnlyExports(files: ReadonlyMap<string, string>): ResidueFinding[] {
  const findings: ResidueFinding[] = [];
  const production = [...files].filter(
    ([file]) => isProduction(file) && /\.[cm]?[jt]sx?$/u.test(file),
  );
  const tests = [...files].filter(
    ([file]) => /^test\//u.test(file) && /\.[cm]?[jt]sx?$/u.test(file),
  );
  for (const [file, source] of production) {
    for (const name of exportedNames(source, file)) {
      if (name.length < 4) continue;
      const word = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'u');
      const usedInProduction = production.some(
        ([other, text]) => other !== file && word.test(text),
      );
      if (usedInProduction) continue;
      const testConsumer = tests.find(([, text]) => word.test(text));
      if (!testConsumer) continue;
      findings.push({
        rule: 'test-only-export',
        path: file,
        symbol: name,
        kind: 'warning',
        evidence: `Only test consumer: ${testConsumer[0]}`,
      });
    }
  }
  return findings;
}

/** Collect all blocking and advisory residue findings in a repository root. */
export function collectResidue(root: string): ResidueFinding[] {
  checkEntries(root);
  const files = readUsageFiles(root);
  const findings: ResidueFinding[] = [];
  for (const finding of scanUsage(files)) {
    findings.push({
      rule: finding.rule,
      path: finding.path,
      symbol: finding.symbol,
      kind: finding.kind === 'unused' ? 'blocking' : 'warning',
      evidence: finding.evidence,
    });
  }
  findings.push(...knipFindings(root));
  const allSources = new Map(files);
  const testRoot = path.join(root, 'test');
  if (existsSync(testRoot)) {
    for (const entry of readdirSync(testRoot, { recursive: true, encoding: 'utf8' })) {
      const relative = `test/${entry.split(path.sep).join('/')}`;
      if (/\.[cm]?[jt]sx?$/u.test(relative))
        allSources.set(relative, readFileSync(path.join(root, relative), 'utf8'));
    }
  }
  findings.push(...findTestOnlyExports(allSources));
  return findings.sort((left, right) => residueKey(left).localeCompare(residueKey(right)));
}

export interface ResidueEvaluation {
  readonly ok: boolean;
  readonly problems: readonly string[];
  readonly warnings: readonly ResidueFinding[];
  readonly added: readonly ResidueFinding[];
  readonly retained: readonly ResidueFinding[];
  readonly removed: readonly BaselineEntry[];
}

function describeFinding(finding: ResidueFinding, base?: string): string {
  return (
    `[new ${finding.rule}] ${finding.path}${finding.line ? `:${finding.line}` : ''} ${finding.symbol} — ${finding.evidence}` +
    (base ? `; target baseline ${base}` : '') +
    '; fix it or add a reviewed baseline entry with reason and tracking issue'
  );
}

/** Compare current findings and a reviewed baseline without allowing equal-size replacement. */
export function evaluateLocal(
  findings: readonly ResidueFinding[],
  baseline: ResidueBaseline,
): ResidueEvaluation {
  const blocking = findings.filter((finding) => finding.kind === 'blocking');
  const byKey = new Map(blocking.map((finding) => [residueKey(finding), finding]));
  const baselineKeys = new Set(baseline.entries.map((entry) => residueKey(entry)));
  const added = blocking.filter((finding) => !baselineKeys.has(residueKey(finding)));
  const removed = baseline.entries.filter((entry) => !byKey.has(residueKey(entry)));
  const problems = [
    ...added.map((finding) => describeFinding(finding)),
    ...removed.map(
      (entry) =>
        `[resolved-baseline] ${entry.path} ${entry.rule} ${entry.symbol} no longer exists; remove its baseline entry`,
    ),
  ];
  return {
    ok: problems.length === 0,
    problems,
    warnings: findings.filter((finding) => finding.kind === 'warning'),
    added,
    retained: blocking.filter((finding) => baselineKeys.has(residueKey(finding))),
    removed,
  };
}

/** Compare a PR checkout against the target branch's reviewed baseline. */
export function evaluatePullRequest(
  findings: readonly ResidueFinding[],
  currentBaseline: ResidueBaseline,
  baseBaseline: ResidueBaseline,
): ResidueEvaluation {
  const blocking = findings.filter((finding) => finding.kind === 'blocking');
  const byKey = new Map(blocking.map((finding) => [residueKey(finding), finding]));
  const currentKeys = new Set(currentBaseline.entries.map((entry) => residueKey(entry)));
  const baseKeys = new Set(baseBaseline.entries.map((entry) => residueKey(entry)));
  const problems: string[] = [];
  const added: ResidueFinding[] = [];
  for (const finding of blocking) {
    const key = residueKey(finding);
    if (baseKeys.has(key)) continue;
    added.push(finding);
    problems.push(describeFinding(finding));
  }
  const expansion = currentBaseline.entries.filter((entry) => !baseKeys.has(residueKey(entry)));
  for (const entry of expansion)
    problems.push(
      `[baseline-expanded] ${entry.path} ${entry.rule} ${entry.symbol} is not in the target baseline; cannot hide new findings by expanding the baseline`,
    );
  for (const entry of baseBaseline.entries) {
    const key = residueKey(entry);
    if (currentKeys.has(key) || !byKey.has(key)) continue;
    problems.push(
      `[baseline-missing] ${entry.path} ${entry.rule} ${entry.symbol} still exists but was removed from the baseline`,
    );
  }
  const removed = baseBaseline.entries.filter((entry) => !currentKeys.has(residueKey(entry)));
  for (const entry of removed) {
    if (byKey.has(residueKey(entry))) continue;
    // A resolved finding removed from both code and baseline is the intended shrink.
  }
  const stale = currentBaseline.entries.filter(
    (entry) => baseKeys.has(residueKey(entry)) && !byKey.has(residueKey(entry)),
  );
  for (const entry of stale)
    problems.push(
      `[resolved-baseline] ${entry.path} ${entry.rule} ${entry.symbol} no longer exists; remove its baseline entry`,
    );
  return {
    ok: problems.length === 0,
    problems: [...new Set(problems)],
    warnings: findings.filter((finding) => finding.kind === 'warning'),
    added,
    retained: blocking.filter((finding) => baseKeys.has(residueKey(finding))),
    removed,
  };
}

export function loadBaseline(root: string, relative = DEFAULT_BASELINE): ResidueBaseline {
  const file = path.resolve(root, relative);
  if (!file.startsWith(path.resolve(root) + path.sep))
    throw new ResidueScannerError('baseline_outside_root');
  return parseBaseline(JSON.parse(readFileSync(file, 'utf8')));
}

/** Read the target branch's trusted baseline from git without checking it out. */
export function loadBaseBaseline(root: string, baseSha: string): ResidueBaseline | null {
  if (!/^[a-f0-9]{40}$/u.test(baseSha)) throw new ResidueScannerError('missing_base_sha');
  const git = spawnSync('git', ['-C', root, 'show', `${baseSha}:${DEFAULT_BASELINE}`], {
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (git.error || git.status !== 0) {
    const exists = spawnSync('git', ['-C', root, 'cat-file', '-e', `${baseSha}^{commit}`], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    if (exists.status === 0 && /does not exist|exists on disk, but not in/u.test(git.stderr ?? ''))
      return null;
    throw new ResidueScannerError(`base_baseline_unavailable:${baseSha}`);
  }
  try {
    return parseBaseline(JSON.parse(git.stdout));
  } catch {
    throw new ResidueScannerError(`base_baseline_invalid:${baseSha}`);
  }
}

function warningsByModule(warnings: readonly ResidueFinding[]): Record<string, number> {
  const groups: Record<string, number> = {};
  for (const warning of warnings) groups[warning.path] = (groups[warning.path] ?? 0) + 1;
  return groups;
}

function baseShaFromEnvironment(): string | undefined {
  const explicit = process.env.COSPACE_RESIDUE_BASE?.trim();
  if (explicit) return explicit;
  if (process.env.GITHUB_EVENT_NAME !== 'pull_request') return undefined;
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (eventPath) {
    try {
      const event = JSON.parse(readFileSync(eventPath, 'utf8')) as {
        pull_request?: { base?: { sha?: unknown } };
      };
      if (typeof event.pull_request?.base?.sha === 'string') return event.pull_request.base.sha;
    } catch {
      /* fall through to explicit failure */
    }
  }
  throw new ResidueScannerError('missing_base_sha');
}

function formatAnnotations(problems: readonly string[], warnings: readonly ResidueFinding[]) {
  if (process.env.GITHUB_ACTIONS !== 'true') return;
  for (const problem of problems)
    console.log(`::error title=residue::${problem.replace(/\r?\n/g, ' ')}`);
  for (const warning of warnings)
    console.log(
      `::warning file=${warning.path}${warning.line ? `,line=${warning.line}` : ''},title=residue::[${warning.rule}] ${warning.symbol} — ${warning.evidence}`,
    );
}

async function main() {
  const { values } = parseArgs({
    options: {
      root: { type: 'string' },
      baseline: { type: 'string' },
      base: { type: 'string' },
      json: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });
  const root = path.resolve(values.root ?? DEFAULT_ROOT);
  const baseline = loadBaseline(root, values.baseline ?? DEFAULT_BASELINE);
  const baseSha = values.base ?? baseShaFromEnvironment();
  const findings = collectResidue(root);
  const baseBaseline = baseSha ? loadBaseBaseline(root, baseSha) : null;
  const evaluation = baseBaseline
    ? evaluatePullRequest(findings, baseline, baseBaseline)
    : evaluateLocal(findings, baseline);
  const report = {
    schema: 1,
    root,
    mode: baseSha && !baseBaseline ? 'initial_baseline' : baseSha ? 'pull_request' : 'local',
    baseSha: baseSha ?? null,
    findings: findings.length,
    blocking: findings.filter((finding) => finding.kind === 'blocking').length,
    warnings: evaluation.warnings.length,
    baselineEntries: baseline.entries.length,
    added: evaluation.added.length,
    retained: evaluation.retained.length,
    removed: evaluation.removed.length,
    warningModules: warningsByModule(evaluation.warnings),
    problems: evaluation.problems,
    ok: evaluation.ok,
  };
  if (values.json)
    console.log(JSON.stringify({ ...report, details: findings, evaluation }, null, 2));
  else {
    for (const problem of evaluation.problems) console.error(`residue-check: ${problem}`);
    for (const [file, count] of Object.entries(report.warningModules))
      console.error(`residue-check: warning ${file}: ${count} advisory finding(s)`);
    console.log(
      `residue-check: ${report.blocking} blocking finding(s), ${report.baselineEntries} baseline entries, ` +
        `${report.added} added, ${report.retained} retained, ${report.removed} removed, ${report.warnings} advisory warning(s)`,
    );
    console.log('Reproduce: npm run check:residue');
  }
  formatAnnotations(evaluation.problems, evaluation.warnings);
  if (process.env.GITHUB_STEP_SUMMARY)
    try {
      const summary = [
        '',
        '### Residue check',
        '',
        `- Mode: ${report.mode}`,
        `- Blocking: ${report.blocking}; baseline: ${report.baselineEntries}; added: ${report.added}; retained: ${report.retained}; removed: ${report.removed}; warnings: ${report.warnings}`,
        ...evaluation.problems.slice(0, 50).map((problem) => `- ${problem}`),
        '',
      ].join('\n');
      const { appendFileSync } = await import('node:fs');
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
    } catch {
      /* summary is advisory */
    }
  if (!evaluation.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    const code =
      error instanceof ResidueScannerError
        ? error.message
        : `scanner_error:${error instanceof Error ? error.message : String(error)}`;
    if (process.argv.includes('--json'))
      console.log(
        JSON.stringify({ schema: 1, ok: false, status: 'scanner_error', errorCode: code }, null, 2),
      );
    console.error(`residue-check: scanner failed: ${code}`);
    process.exitCode = 2;
  }
}
