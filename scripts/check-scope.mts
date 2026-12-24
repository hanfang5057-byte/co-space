import { releaseAcceptance } from './lib/release-acceptance.mts';
import { spawn, spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { spec, type TestEvent } from 'node:test/reporters';
import { branchFloors, checkCoverage } from './lib/test-coverage.mts';

const testExtension = '.test.{ts,tsx,mts,cts,js,mjs,cjs}';
const rootTests = (prefix: string) => `test/${prefix}${testExtension}`;
const moduleTests = (directory: string) => `${directory}/test/**/*${testExtension}`;
const coreTests = moduleTests('packages/review-core');
const migrationTests = [
  'kernel-state-autoupgrade',
  'review-kernel-state-migration',
  'sqlite-schema-migration',
  'profile-backup',
] as const;
const sendingTests = ['host-send-concurrency', 'space-review-send'] as const;
const browserDevTests = [
  'browser-extension-dev-host',
  'browser-extension-dev-watch',
  'dev-skill',
] as const;
const scopes: Record<string, string[]> = {
  node: [rootTests('**/*'), moduleTests('{packages,adapters,apps}/*')],
  'review-core': [
    coreTests,
    rootTests('{kernel-purity,domain-model-type-contract,domain-architecture}'),
  ],
  storage: [
    moduleTests('packages/{storage-sqlite,storage-indexeddb,profile}'),
    rootTests(
      '{review-storage-*,sqlite-*,indexeddb-*,profile-*,*migration*,*autoupgrade*,migrate-data,domain-storage-*,domain-invariant-*}',
    ),
  ],
  migration: [rootTests(`{${migrationTests.join(',')}}`)],
  sending: [rootTests(`{${sendingTests.join(',')}}`)],
  'transport-http': [
    moduleTests('packages/transport-http'),
    rootTests('{transport-http-*,document-change-sync*,dsh-route-auth}'),
  ],
  'transport-mcp': [
    moduleTests('packages/transport-mcp'),
    rootTests('{mcp,mcp-*,companion-version,review-api-contract}'),
  ],
  dsh: [
    moduleTests('adapters/dsh'),
    rootTests('{dsh-*,host,host-*,client-bundle,send-target,user,workspace-name}'),
  ],
  'browser-dev': [rootTests('{browser-extension-dev-*,dev-skill}')],
  'browser-extension': [
    moduleTests('apps/browser-extension'),
    rootTests('{browser-*,extension-*,popup-model,browser-bridge-protocol,companion-update-*}'),
  ],
  'review-ui': [
    moduleTests('packages/review-ui'),
    rootTests(
      '{first-run-sample,space-*,markdown-*,annotation-*,document-*,hover-preview,home-documents,comment-range,theme-contract}',
    ),
  ],
  'sample-workspace': [moduleTests('packages/sample-workspace'), rootTests('sample-*')],
  site: [moduleTests('apps/site'), rootTests('{site-*,semver-order,brand-metadata,build-version}')],
  installer: [rootTests('{install-*,release-install}')],
  tooling: [
    rootTests(
      '{check-scope,check-pr-scope,check-coverage,agent-*,architecture-dependencies,domain-architecture,check-copy,check-residue,dependency-overrides,dev-*,install-skill-update,locale*,npm-prefer-online,release-install,release-tag,skill-lifecycle,typed-service-*}',
    ),
  ],
};

/** High-risk modules that must run completely in every full Node test pass. */
const requiredModules: Partial<Record<string, readonly string[]>> = {
  node: [...migrationTests, ...sendingTests],
  migration: migrationTests,
  sending: sendingTests,
  installer: ['install-skill-update', 'release-install'],
  'browser-dev': browserDevTests,
};

const clientBundleTests = new Set(['test/client-bundle', 'test/host', 'test/dsh-seams']);
const rustCompanionTests = new Set(['test/mcp-conformance', 'test/mcp-audit-remediation']);
const architectureCoreTests = new Set([
  'test/architecture-cli',
  'test/document-session-architecture',
  'test/domain-architecture',
]);
const architectureApiTests = new Set([
  'test/architecture-dependencies',
  'test/review-api-architecture',
  'test/typed-service-architecture',
]);
const coverageExcludedTests = new Set([...architectureCoreTests, ...architectureApiTests]);
/**
 * Tests that do not execute the branch-floored packages. They run in their own
 * parallel CI job so the coverage job only pays for tests that contribute to
 * the measured floors. Changing this list requires checking the coverage totals.
 */
const browserTests = new Set([
  'test/annotation-connector',
  'test/browser-bridge-access',
  'test/browser-bridge-protocol',
  'test/browser-diagnostics-surface',
  'test/browser-extension-dev-host',
  'test/browser-extension-dev-watch',
  'test/browser-extension-icons',
  'test/browser-extension-messages',
  'test/comment-range',
  'test/document-session-react',
  'test/extension-change-channel',
  'test/extension-e2e-report',
  'test/first-run-sample',
  'test/hover-preview',
  'test/markdown-editor-refresh',
  'test/popup-model',
  'test/space-review-document-switch',
]);

const popupTests = new Set(['test/browser-popup']);

const toolingATests = new Set([
  'test/acceptance',
  'test/check-scope',
  'test/check-workspace',
  'test/document-navigation',
  'test/document-session-controller',
  'test/document-session-remediation',
  'test/document-session-state',
  'test/document-surface-shell',
  'test/install-skill-update',
  'test/profile-backup-files',
  'test/profile-home',
  'test/site-companion-downloads',
  'test/skill-lifecycle',
  'test/space-reference',
  'test/space-surface-header',
  'test/user',
  'test/workspace-name',
]);

const toolingBTests = new Set([
  'test/acceptance-page',
  'test/brand-metadata',
  'test/build-version',
  'test/check-copy',
  'test/check-residue',
  'test/check-coverage',
  'test/check-mutations',
  'test/check-pr-scope',
  'test/client-bundle',
  'test/companion-update-signing',
  'test/companion-update-status',
  'test/companion-version',
  'test/dependency-overrides',
  'test/dev-dsh',
  'test/dev-skill',
  'test/dsh-documents',
  'test/dsh-engine',
  'test/dsh-exports',
  'test/dsh-floor',
  'test/dsh-picker-style',
  'test/dsh-review-card',
  'test/dsh-seams',
  'test/dsh-shell-icon',
  'test/dsh-tool-views',
  'test/export',
  'test/home-documents',
  'test/locale-keys',
  'test/locales',
  'test/npm-prefer-online',
  'test/release-install',
  'test/release-manifest',
  'test/release-tag',
  'test/review-api-contract',
  'test/semver-order',
  'test/send-target',
  'test/service-state',
  'test/site-deploy-trigger',
  'test/site-stable-install',
  'test/theme-contract',
]);

const otherTests = new Set([...browserTests, ...popupTests, ...toolingATests, ...toolingBTests]);
const nonCoverageSuites: Readonly<Record<string, ReadonlySet<string>>> = {
  architecture: coverageExcludedTests,
  'architecture-core': architectureCoreTests,
  'architecture-api': architectureApiTests,
  other: otherTests,
  'other-browser': browserTests,
  'other-popup': popupTests,
  'other-tooling-a': toolingATests,
  'other-tooling-b': toolingBTests,
};
const manifest = 'apps/cospace-companion/Cargo.toml';
const normalize = (file: string) => file.split(path.sep).join('/');
const command = (kind: 'case' | 'scope', args: string[]) => {
  const quoted = args.map((arg) => {
    if (/^[\w./-]+$/u.test(arg)) return arg;
    return process.platform === 'win32'
      ? `'${arg.replaceAll("'", "''")}'`
      : `'${arg.replaceAll("'", "'\"'\"'")}'`;
  });
  return `npm run check:${kind} -- ${quoted.join(' ')}`;
};

function reportReproduction(kind: 'case' | 'scope', args: string[]): void {
  console.error(`Reproduce: ${command(kind, args)}`);
}

function installerSkipReason() {
  if (process.platform === 'win32') return 'install.sh targets macOS and Linux';
  // A missing tool is optional only for local Unix development.
  return process.env.CI === 'true' ? undefined : 'PowerShell is not installed';
}

interface NodeChecks {
  name?: string;
  measureCoverage?: boolean;
  requireAll?: boolean;
  platformSkip?: string;
  requiredModules?: readonly string[];
}

async function checkNode(
  files: string[],
  {
    name,
    measureCoverage = false,
    requireAll = false,
    platformSkip,
    requiredModules = [],
  }: NodeChecks = {},
): Promise<number> {
  const firstFile = files[0] ?? '';
  if (!firstFile) throw new Error('No test files matched the selected module.');
  const missingRequired = requiredModules.filter(
    (base) => !files.some((file) => file.startsWith(`test/${base}.test.`)),
  );
  if (missingRequired.length > 0) {
    console.error(
      `Missing required test file${missingRequired.length === 1 ? '' : 's'}: ${missingRequired
        .map((base) => `test/${base}.test.*`)
        .join(', ')}`,
    );
    return 1;
  }
  if (files.some((file) => clientBundleTests.has(file.replace(/\.test\.[^.]+$/u, '')))) {
    const build = spawnSync(process.execPath, ['scripts/build-client.mts'], { stdio: 'inherit' });
    if (build.error || build.status !== 0) {
      if (build.error) console.error(build.error.message);
      console.error('Reproduce: npm run build:client');
      return 1;
    }
  }
  if (
    files.some((file) => rustCompanionTests.has(file.replace(/\.test\.[^.]+$/u, ''))) &&
    !process.env.COSPACE_COMPANION_BIN
  ) {
    const build = spawnSync('cargo', ['build', '--locked', '--manifest-path', manifest], {
      stdio: 'inherit',
    });
    if (build.error || build.status !== 0) {
      if (build.error) console.error(build.error.message);
      console.error(`Reproduce: cargo build --locked --manifest-path ${manifest}`);
      return 1;
    }
  }

  const pattern =
    name === undefined
      ? undefined
      : new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`, 'u');
  const runtimeCoverage = measureCoverage ? await import('./lib/runtime-coverage.mts') : undefined;
  const sources = runtimeCoverage
    ? Object.keys(branchFloors)
        .flatMap((module) =>
          globSync(`packages/${module}/**/*.ts`, {
            exclude: ['**/test/**', '**/dist/**', '**/node_modules/**', '**/*.d.ts'],
          }).map(normalize),
        )
        .filter((file) => runtimeCoverage.hasRuntimeCode(readFileSync(file, 'utf8')))
        .sort()
    : [];
  const configuredConcurrency = process.env.COSPACE_TEST_CONCURRENCY;
  const parsedConcurrency =
    configuredConcurrency && /^[1-9]\d*$/u.test(configuredConcurrency)
      ? Number(configuredConcurrency)
      : undefined;
  const suite = run({
    files,
    testNamePatterns: pattern,
    concurrency: parsedConcurrency && parsedConcurrency <= 32 ? parsedConcurrency : true,
    coverage: measureCoverage,
    coverageIncludeGlobs: sources,
  });
  const covered = new Map<string, { covered: number; total: number }>();
  const failures: string[][] = [];
  const nestingByFile = new Map<string, string[]>();
  const executed = new Set<string>();
  const incompleteByFile = new Map<string, number>();
  let matched = false;
  let success = false;
  let incomplete = 0;
  let outOfPlatform = 0;

  async function* report(): AsyncGenerator<TestEvent> {
    for await (const event of suite) {
      if (event.type === 'test:start' || event.type === 'test:pass' || event.type === 'test:fail') {
        const data = event.data;
        const file = data.file ? normalize(path.relative(process.cwd(), data.file)) : firstFile;
        const fileEvent = data.name === data.file || data.name === file;
        const parents = nestingByFile.get(file) ?? [];
        if (event.type === 'test:start') {
          if (!fileEvent) {
            parents.splice(data.nesting, Infinity, data.name);
            nestingByFile.set(file, parents);
          }
        } else if (event.type === 'test:pass') {
          if (platformSkip && event.data.skip === platformSkip && !event.data.todo) {
            outOfPlatform++;
          } else if (event.data.skip || event.data.todo) {
            incompleteByFile.set(file, (incompleteByFile.get(file) ?? 0) + 1);
          } else if (!fileEvent) {
            const fullName = [...parents.slice(0, data.nesting), data.name].join(' ');
            executed.add(file);
            matched ||= fullName === name;
          }
        } else {
          if (event.data.skip || event.data.todo) {
            incompleteByFile.set(file, (incompleteByFile.get(file) ?? 0) + 1);
          }
          const { error } = event.data.details;
          const failureType = 'failureType' in error ? error.failureType : undefined;
          if (failureType !== 'subtestsFailed' && !event.data.skip && !event.data.todo) {
            const selectedFile = files.includes(file)
              ? file
              : files.length === 1
                ? files[0]
                : undefined;
            if (selectedFile) {
              const fullName = [...parents.slice(0, data.nesting), data.name].join(' ');
              failures.push(fileEvent ? [selectedFile] : [selectedFile, fullName]);
            }
          }
        }
      } else if (event.type === 'test:coverage') {
        for (const file of event.data.summary.files) {
          covered.set(normalize(path.relative(process.cwd(), file.path)), {
            covered: file.coveredBranchCount,
            total: file.totalBranchCount,
          });
        }
        continue;
      } else if (event.type === 'test:summary' && !event.data.file) {
        success = event.data.success;
        incomplete = event.data.counts.skipped + event.data.counts.todo;
      }
      yield event;
    }
  }
  await pipeline(report(), spec(), process.stdout, { end: false });
  for (const args of failures) reportReproduction('case', args);
  incomplete -= outOfPlatform;
  if (requireAll && incomplete > 0) {
    console.error(`Required module has ${incomplete} skipped or TODO tests.`);
    return 1;
  }
  if (requireAll && files.some((file) => !executed.has(file))) {
    console.error('Required test file produced no runnable cases.');
    return 1;
  }
  for (const base of requiredModules) {
    for (const file of files.filter((candidate) => candidate.startsWith(`test/${base}.test.`))) {
      const incompleteCount = incompleteByFile.get(file) ?? 0;
      if (incompleteCount > 0) {
        console.error(`Required test file ${file} has ${incompleteCount} skipped or TODO tests.`);
        return 1;
      }
      if (!executed.has(file)) {
        console.error(`Required test file ${file} produced no runnable cases.`);
        return 1;
      }
    }
  }
  if (success && name !== undefined && !matched) {
    console.error(
      `No runnable test matched "${name}". Check the exact name and any reported skip reason.`,
    );
    reportReproduction('case', files);
    return 1;
  }
  if (measureCoverage) {
    const { report, failures: coverageFailures } = checkCoverage(sources, covered, branchFloors);
    for (const row of report) console.log(row);
    for (const failure of coverageFailures) console.error(failure);
    if (coverageFailures.length) {
      console.error('Reproduce: npm run check:coverage');
      return 1;
    }
  }
  return success ? 0 : 1;
}

function checkCompanionScope(): number {
  const part = process.env.COSPACE_COMPANION_PART;
  if (part !== undefined && part !== 'lint' && part !== 'test') {
    console.error('COSPACE_COMPANION_PART must be lint or test when set.');
    return 2;
  }
  if (part !== 'test') {
    for (const args of [
      ['fmt', '--check', '--manifest-path', manifest],
      ['clippy', '--locked', '--manifest-path', manifest, '--all-targets', '--', '-D', 'warnings'],
    ]) {
      const result = spawnSync('cargo', args, { stdio: 'inherit' });
      if (result.error) console.error(result.error.message);
      if (result.status !== 0) {
        reportReproduction('scope', ['companion']);
        return result.status ?? 1;
      }
    }
  }
  if (part === 'lint') return 0;
  return checkCompanion();
}

function checkCompanion(name?: string, target?: string): number {
  const args = ['test', '--locked', '--manifest-path', manifest];
  if (target) args.push('--test', target);
  if (name) args.push(name, '--', '--exact');
  const result = spawnSync('cargo', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.error) console.error(result.error.message);
  const failures = [...(result.stdout ?? '').matchAll(/^test (.+) \.\.\. FAILED$/gmu)];
  for (const failure of failures) {
    const file = target ? `apps/cospace-companion/tests/${target}.rs` : 'companion';
    reportReproduction('case', [file, failure[1] ?? '']);
  }
  if (result.status !== 0 && !failures.length) {
    if (target) reportReproduction('case', [`apps/cospace-companion/tests/${target}.rs`]);
    else reportReproduction('scope', ['companion']);
  }
  if (result.status === 0 && name && !/^test result: ok\. [1-9]\d* passed;/mu.test(result.stdout)) {
    console.error(
      `No runnable test matched "${name}". Check the exact name and any reported skip reason.`,
    );
    return 1;
  }
  return result.status ?? 1;
}

/** Module names accepted by the focused test runner. */
export const scopeNames = [...Object.keys(scopes), 'companion'];

const testBase = (file: string): string => file.replace(/\.test\.[^.]+$/u, '');
const isCoverageExcluded = (file: string): boolean => coverageExcludedTests.has(testBase(file));
const isOtherTest = (file: string): boolean => otherTests.has(testBase(file));

function runSuiteChild(suite: 'architecture' | 'other'): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [path.resolve(import.meta.dirname, 'check-scope.mts'), 'scope', 'node'],
      {
        env: { ...process.env, COSPACE_CHECK_SUITE: suite },
        stdio: 'inherit',
      },
    );
    child.once('error', (error) => {
      console.error(error.message);
      resolve(1);
    });
    child.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

async function runNodeChecks(files: string[], options: NodeChecks): Promise<number> {
  const suite = process.env.COSPACE_CHECK_SUITE;
  const suiteSelection = suite ? nonCoverageSuites[suite] : undefined;
  if (suiteSelection) {
    const selected = files.filter((file) => suiteSelection.has(testBase(file)));
    if (!selected.length) throw new Error(`No ${suite} test files matched.`);
    return checkNode(selected, {
      ...options,
      measureCoverage: false,
      requireAll: false,
      requiredModules: [],
    });
  }
  if (options.measureCoverage && suite === 'coverage') {
    const coverageFiles = files.filter((file) => !isCoverageExcluded(file) && !isOtherTest(file));
    if (!coverageFiles.length) throw new Error('No coverage test files matched.');
    return checkNode(coverageFiles, options);
  }
  if (!options.measureCoverage) return checkNode(files, options);
  const coverageFiles = files.filter((file) => !isCoverageExcluded(file) && !isOtherTest(file));
  const architectureFiles = files.filter(isCoverageExcluded);
  const otherFiles = files.filter(isOtherTest);
  if (!architectureFiles.length && !otherFiles.length) return checkNode(files, options);
  if (!coverageFiles.length) {
    return checkNode(files, { ...options, measureCoverage: false });
  }
  const statuses = await Promise.all([
    checkNode(coverageFiles, options),
    architectureFiles.length ? runSuiteChild('architecture') : Promise.resolve(0),
    otherFiles.length ? runSuiteChild('other') : Promise.resolve(0),
  ]);
  return statuses.every((status) => status === 0) ? 0 : 1;
}

if (import.meta.main) {
  const [mode, selected, name, ...extra] = process.argv.slice(2);
  try {
    if (mode === 'release' && selected && name && !extra.length) {
      process.exitCode = await releaseAcceptance(selected, name);
    } else if (mode === 'coverage' && selected === undefined) {
      process.exitCode = await runNodeChecks(
        globSync(scopes.node ?? [])
          .map(normalize)
          .sort(),
        { measureCoverage: true, requiredModules: requiredModules.node },
      );
    } else if (mode === 'scope' && selected === '--list' && name === undefined) {
      console.log(scopeNames.join('\n'));
    } else if (mode === 'scope' && selected && name === undefined && selected === 'companion') {
      process.exitCode = checkCompanionScope();
    } else if (
      mode === 'scope' &&
      selected &&
      name === undefined &&
      Object.hasOwn(scopes, selected)
    ) {
      const files = [...new Set(globSync(scopes[selected] ?? []).map(normalize))].sort();
      const measureCoverage =
        selected === 'node' &&
        process.env.COSPACE_CHECK_COVERAGE === '1' &&
        !(process.env.COSPACE_CHECK_SUITE && process.env.COSPACE_CHECK_SUITE in nonCoverageSuites);
      const options: NodeChecks = {
        measureCoverage,
        requireAll: selected !== 'node' && requiredModules[selected] !== undefined,
        platformSkip: selected === 'installer' ? installerSkipReason() : undefined,
        requiredModules: requiredModules[selected],
      };
      process.exitCode =
        selected === 'node' ? await runNodeChecks(files, options) : await checkNode(files, options);
      if (process.exitCode !== 0) reportReproduction('scope', [selected]);
    } else if (mode === 'case' && selected && extra.length === 0 && name !== '') {
      if (selected === 'companion') {
        process.exitCode = checkCompanion(name);
      } else {
        const file = normalize(path.relative(process.cwd(), path.resolve(selected)));
        const rust = /^apps\/cospace-companion\/tests\/([\w-]+)\.rs$/u.exec(file);
        if (rust?.[1] && globSync(file).includes(path.normalize(file))) {
          process.exitCode = checkCompanion(name, rust[1]);
        } else {
          const allowed = globSync(scopes.node ?? []).map(normalize);
          if (!allowed.includes(file)) throw new Error(`Unknown test file: ${file}`);
          process.exitCode = await checkNode([file], { name });
        }
      }
    } else {
      throw new Error(
        'Usage: npm run check:scope -- <module|--list> or npm run check:case -- <test-file|companion> [exact case name]',
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
