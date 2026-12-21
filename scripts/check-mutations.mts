/**
 * Run targeted mutation samples in a disposable copy of the repository.
 *
 * Each sample mutates one product file, runs a single behavior assertion, and
 * verifies that the mutation is caught by the expected assertion. The real
 * worktree is never modified; the copy always uses the current tracked files.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
let activeCopy: string | undefined;
const cleanupCopy = () => {
  if (!activeCopy) return;
  try {
    rmSync(activeCopy, { recursive: true, force: true });
  } catch {}
  activeCopy = undefined;
};
process.on('exit', cleanupCopy);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    cleanupCopy();
    process.exit(1);
  });

export interface MutationSample {
  readonly id: string;
  readonly title: string;
  /** These samples only accept behavior assertions, not static source checks. */
  readonly layer: 'behavior';
  readonly host: 'browser' | 'host';
  readonly file: string;
  readonly find: string;
  readonly replace: string;
  readonly testFile: string;
  readonly caseName: string;
  /** Literal fragment present in the test source when the full case name is built dynamically. */
  readonly caseMarker?: string;
  readonly expectedPattern: string;
  readonly control?: true;
}

export const MUTATIONS: readonly MutationSample[] = [
  {
    id: 'delete-send',
    title: 'Delete comment send action',
    layer: 'behavior',
    host: 'browser',
    file: 'packages/review-ui/src/use-space-review.ts',
    find: '    const result = await controller.sendComments(mode);',
    replace: '    const result = null;',
    testFile: 'test/space-review-send.test.ts',
    caseName:
      'the send control requires confirmation and posts the selected session and comments once',
    expectedPattern: 'the conversation was never called',
  },
  {
    id: 'block-diagnostics',
    title: 'Block the diagnostics entry',
    layer: 'behavior',
    host: 'browser',
    file: 'packages/review-ui/src/SpaceApp.tsx',
    find: 'onClick={openDiagnostics}',
    replace: 'onClick={() => {}}',
    testFile: 'test/browser-diagnostics-surface.test.ts',
    caseName: 'a mounted workbench opens and exports diagnostics while the service is blocked',
    expectedPattern: 'the diagnostics dialog did not open while blocked',
  },
  {
    id: 'disable-scroll',
    title: 'Disable the document scrollport',
    layer: 'behavior',
    host: 'browser',
    file: 'packages/review-ui/src/space.css',
    find: '.space-paper-wrap { position:relative; flex:1 1 0; min-inline-size:0; min-block-size:0; overflow:auto;',
    replace:
      '.space-paper-wrap { position:relative; flex:1 1 0; min-inline-size:0; min-block-size:0; overflow:hidden;',
    testFile: 'test/document-surface-shell.test.ts',
    caseName: 'page surface scrolls and keeps the editor toolbar visible at wide width',
    caseMarker: 'surface scrolls and keeps the editor toolbar visible at',
    expectedPattern: 'Expected a scrollable paper wrapper, received overflow-y: hidden',
  },
  {
    id: 'site-copy-truncate',
    title: 'Truncate the copied site install command',
    layer: 'behavior',
    host: 'browser',
    file: 'apps/site/Site.tsx',
    find: '      await navigator.clipboard.writeText(command);',
    replace: '      await navigator.clipboard.writeText(command.slice(1));',
    testFile: 'test/site-stable-install.test.ts',
    caseName:
      'built site copies bilingual DSH commands and links the extension store and ZIP fallback in Chromium',
    expectedPattern: 'command copy did not match the released version',
  },
  {
    id: 'extension-copy-truncate',
    title: 'Truncate the copied extension install prompt',
    layer: 'behavior',
    host: 'browser',
    file: 'apps/browser-extension/popup-entry.tsx',
    find: '      await navigator.clipboard.writeText(text);',
    replace: '      await navigator.clipboard.writeText(text.slice(1));',
    testFile: 'test/browser-popup.test.ts',
    caseName: 'popup first-run install prompt and reconnect / en',
    expectedPattern: 'the install prompt must be copied in full',
  },
  {
    id: 'control',
    title: 'Harmless comment-only control (must survive)',
    layer: 'behavior',
    host: 'browser',
    file: 'packages/review-ui/src/use-space-review.ts',
    find: '  const send = async (mode?: SendMode) => {',
    replace: '  // harmless mutation control\n  const send = async (mode?: SendMode) => {',
    testFile: 'test/space-review-send.test.ts',
    caseName:
      'the send control requires confirmation and posts the selected session and comments once',
    expectedPattern: 'control sample must remain green',
    control: true,
  },
];

type SampleOutcome =
  'caught' | 'survived' | 'not_run' | 'skipped' | 'unexpected_failure' | 'timeout';

export interface SampleResult {
  readonly id: string;
  readonly title: string;
  readonly layer: 'behavior';
  readonly host: 'browser' | 'host';
  readonly file: string;
  readonly testFile: string;
  readonly caseName: string;
  readonly expectedPattern: string;
  readonly baseline: 'passed' | 'failed';
  readonly outcome: SampleOutcome;
  readonly exitCode: number | null;
  readonly capturedAssertion?: string;
  readonly detail?: string;
}

export interface MutationReport {
  readonly schemaVersion: 1;
  readonly commit: string;
  readonly dirtyWorktree: boolean;
  readonly isolatedCopy: true;
  readonly baseline: readonly {
    readonly id: string;
    readonly passed: boolean;
    readonly detail?: string;
  }[];
  readonly samples: readonly SampleResult[];
  readonly restoredBaseline: readonly {
    readonly id: string;
    readonly passed: boolean;
    readonly detail?: string;
  }[];
  readonly ok: boolean;
}

interface RunResult {
  readonly status: number | null;
  readonly executed: boolean;
  readonly skipped: boolean;
  readonly failed: boolean;
  readonly diagnostic: string;
  readonly output: string;
  readonly timedOut: boolean;
}

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

export interface ParsedTapCase {
  readonly executed: boolean;
  readonly skipped: boolean;
  readonly failed: boolean;
  readonly diagnostic: string;
}

function tapErrorField(blockLines: readonly string[]): string {
  for (let index = 0; index < blockLines.length; index += 1) {
    const line = blockLines[index] ?? '';
    const match = /^(\s*)error:\s*(.*)$/u.exec(line);
    if (!match) continue;
    const fieldIndent = match[1]?.length ?? 0;
    let value = (match[2] ?? '').trim();
    if (value === '' || /^[>|][+-]?$/u.test(value)) {
      const folded = value.startsWith('>');
      const parts: string[] = [];
      for (let next = index + 1; next < blockLines.length; next += 1) {
        const lineValue = blockLines[next] ?? '';
        if (lineValue.trim() === '') {
          if (parts.length) parts.push('');
          continue;
        }
        const indent = lineValue.length - lineValue.trimStart().length;
        if (indent <= fieldIndent) break;
        parts.push(lineValue.trimStart());
      }
      value = (folded ? parts.join(' ') : parts.join('\n')).trim();
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1).replaceAll("''", "'");
    } else if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replaceAll('\\"', '"').replaceAll('\\n', '\n');
    }
    return value;
  }
  return '';
}

/** Extract the target test's own TAP result and its attached error field. */
export function parseTapCase(output: string, caseName: string): ParsedTapCase {
  const lines = output.split(/\r?\n/u);
  const linePattern = new RegExp(
    `^(\\s*)(not ok|ok)\\s+\\d+\\s+-\\s+${escapeRegExp(caseName)}(?:\\s+#\\s*(SKIP|TODO).*)?\\s*$`,
    'u',
  );
  let found: { lineIndex: number; indent: number; status: string; skipped: boolean } | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const match = linePattern.exec(lines[index] ?? '');
    if (!match) continue;
    found = {
      lineIndex: index,
      indent: match[1]?.length ?? 0,
      status: match[2] ?? 'ok',
      skipped: Boolean(match[3]),
    };
    break;
  }
  if (!found) return { executed: false, skipped: false, failed: false, diagnostic: '' };
  if (found.skipped) return { executed: true, skipped: true, failed: false, diagnostic: '' };
  let started = false;
  let blockIndent = 0;
  const blockLines: string[] = [];
  for (let index = found.lineIndex + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const indent = line.length - line.trimStart().length;
    if (!started) {
      if (line.trim() === '') continue;
      if (line.trim() === '---' && indent > found.indent) {
        started = true;
        blockIndent = indent;
        continue;
      }
      if (indent <= found.indent) break;
      break;
    }
    if (line.trim() === '...' && indent === blockIndent) break;
    blockLines.push(line);
  }
  return {
    executed: true,
    skipped: false,
    failed: found.status === 'not ok',
    diagnostic: started ? tapErrorField(blockLines) : '',
  };
}

/** Classify one run without letting unrelated failures or log text count as caught. */
export function classifyMutationRun(
  sample: MutationSample,
  run: { status: number | null; output: string; timedOut?: boolean },
): SampleOutcome {
  if (run.timedOut) return 'timeout';
  const parsed = parseTapCase(run.output, sample.caseName);
  if (!parsed.executed) return 'not_run';
  if (parsed.skipped) return 'skipped';
  if (!parsed.failed) return run.status === 0 ? 'survived' : 'unexpected_failure';
  return new RegExp(sample.expectedPattern, 'u').test(parsed.diagnostic)
    ? 'caught'
    : 'unexpected_failure';
}

function runCase(cwd: string, testFile: string, caseName: string): RunResult {
  const result = spawnSync(
    process.execPath,
    [
      '--test',
      '--test-reporter=tap',
      '--test-name-pattern',
      `^${escapeRegExp(caseName)}$`,
      testFile,
    ],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1' },
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  const parsed = parseTapCase(output, caseName);
  return {
    status: result.status,
    ...parsed,
    output,
    timedOut:
      (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' ||
      result.error?.message.includes('ETIMEDOUT') === true,
  };
}

function firstPatternLine(output: string, pattern: string): string | undefined {
  const match = new RegExp(pattern, 'u').exec(output);
  if (!match) return undefined;
  const line =
    output
      .slice(0, match.index + match[0].length)
      .split('\n')
      .at(-1) ?? match[0];
  return line.replace(/\s+/gu, ' ').trim().slice(0, 300);
}

async function copyTrackedTree(directory: string): Promise<void> {
  const listed = execFileSync('git', ['ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const files = listed.split('\0').filter(Boolean);
  for (const file of files) {
    const source = path.join(root, file);
    if (!existsSync(source)) throw new Error(`Tracked file is missing from worktree: ${file}`);
    const destination = path.join(directory, file);
    mkdirSync(path.dirname(destination), { recursive: true });
    cpSync(source, destination, { preserveTimestamps: true });
  }
  const modules = path.join(root, 'node_modules');
  if (!existsSync(modules)) throw new Error('node_modules is missing; run npm ci first');
  await symlink(
    modules,
    path.join(directory, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
}

function baseline(directory: string, samples: readonly MutationSample[]) {
  return samples.map((sample) => {
    const result = runCase(directory, sample.testFile, sample.caseName);
    const passed = result.status === 0 && result.executed && !result.skipped && !result.failed;
    return {
      id: sample.id,
      passed,
      ...(passed
        ? {}
        : {
            detail: result.timedOut
              ? 'timed out'
              : !result.executed
                ? 'case was not run (pattern did not match)'
                : result.skipped
                  ? 'case was skipped'
                  : `command failed with exit ${String(result.status)}`,
          }),
    };
  });
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  let sampleSelection: string | undefined;
  let reportPath: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--sample') {
      sampleSelection = args[++index];
    } else if (argument === '--control') {
      sampleSelection = 'control';
    } else if (argument === '--report') {
      reportPath = args[++index];
    } else {
      throw new Error('Usage: node scripts/check-mutations.mts [--sample <id>] [--report <file>]');
    }
  }
  if (sampleSelection !== undefined) {
    if (!MUTATIONS.some((sample) => sample.id === sampleSelection))
      throw new Error(`Unknown mutation sample: ${sampleSelection}`);
  }
  const selected = MUTATIONS.filter((sample) =>
    sampleSelection === undefined ? !sample.control : sample.id === sampleSelection,
  );
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const dirtyWorktree =
    execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: root,
      encoding: 'utf8',
    }).trim().length > 0;

  let directory: string | undefined;
  const report: {
    schemaVersion: 1;
    commit: string;
    dirtyWorktree: boolean;
    isolatedCopy: true;
    baseline: { id: string; passed: boolean; detail?: string }[];
    samples: SampleResult[];
    restoredBaseline: { id: string; passed: boolean; detail?: string }[];
    ok: boolean;
  } = {
    schemaVersion: 1,
    commit,
    dirtyWorktree,
    isolatedCopy: true,
    baseline: [],
    samples: [],
    restoredBaseline: [],
    ok: false,
  };
  try {
    directory = await mkdtemp(path.join(os.tmpdir(), 'cospace-mutations-'));
    activeCopy = directory;
    await copyTrackedTree(directory);

    report.baseline = baseline(directory, selected);
    for (const entry of report.baseline)
      if (!entry.passed) throw new Error(`Baseline failed for ${entry.id}: ${entry.detail ?? ''}`);

    for (const sample of selected) {
      const target = path.join(directory, sample.file);
      const original = await readFile(target, 'utf8');
      const matches = original.split(sample.find).length - 1;
      if (matches !== 1) {
        report.samples.push({
          id: sample.id,
          title: sample.title,
          layer: sample.layer,
          host: sample.host,
          file: sample.file,
          testFile: sample.testFile,
          caseName: sample.caseName,
          expectedPattern: sample.expectedPattern,
          baseline: 'passed',
          outcome: 'not_run',
          exitCode: null,
          detail: `mutation target matched ${matches} times (expected exactly once)`,
        });
        continue;
      }
      await writeFile(target, original.replace(sample.find, sample.replace));
      try {
        const result = runCase(directory, sample.testFile, sample.caseName);
        const outcome = classifyMutationRun(sample, result);
        const captured = firstPatternLine(result.diagnostic, sample.expectedPattern);
        report.samples.push({
          id: sample.id,
          title: sample.title,
          layer: sample.layer,
          host: sample.host,
          file: sample.file,
          testFile: sample.testFile,
          caseName: sample.caseName,
          expectedPattern: sample.expectedPattern,
          baseline: 'passed',
          outcome,
          exitCode: result.status,
          ...(captured ? { capturedAssertion: captured } : {}),
          ...(outcome === 'caught'
            ? {}
            : {
                detail:
                  outcome === 'survived'
                    ? 'mutation survived: behavior assertion stayed green'
                    : outcome === 'not_run'
                      ? 'behavior assertion did not run'
                      : outcome === 'skipped'
                        ? 'behavior assertion was skipped'
                        : outcome === 'timeout'
                          ? 'behavior assertion timed out'
                          : result.failed
                            ? 'target case failed without matching the expected assertion'
                            : 'target case passed; process failed elsewhere',
              }),
        });
      } finally {
        await writeFile(target, original);
      }
    }

    report.restoredBaseline = baseline(directory, selected);
    for (const entry of report.restoredBaseline)
      if (!entry.passed)
        throw new Error(`Restored baseline failed for ${entry.id}: ${entry.detail ?? ''}`);

    report.ok = report.samples.every(
      (sample) =>
        sample.outcome === 'caught' && !MUTATIONS.find((item) => item.id === sample.id)?.control,
    );
    for (const sample of report.samples) {
      console.log(
        `mutation ${sample.id}: ${sample.outcome} via ${sample.testFile} > ${sample.caseName}${
          sample.capturedAssertion ? ` (${sample.capturedAssertion})` : ''
        }`,
      );
    }
    console.log(
      `mutation report: ${report.samples.filter((sample) => sample.outcome === 'caught').length}/${report.samples.length} caught; commit ${commit}${dirtyWorktree ? ' (dirty worktree)' : ''}`,
    );
  } catch (error) {
    report.ok = false;
    console.error(
      `mutation check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    if (directory) {
      await rm(directory, { recursive: true, force: true });
      activeCopy = undefined;
    }
    if (reportPath) {
      await writeFile(
        path.resolve(process.cwd(), reportPath),
        `${JSON.stringify(report, null, 2)}\n`,
      );
    }
  }
  return report.ok ? 0 : 1;
}

if (import.meta.main) process.exitCode = await main();
