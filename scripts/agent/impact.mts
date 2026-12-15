import { execFileSync } from 'node:child_process';
import { isProtectedPath } from './pr-guard.mts';
import { prChecks } from '../check-pr-scope.mts';
import { scopeNames } from '../check-scope.mts';
import { E2E_SCENARIOS } from '../lib/companion-e2e-report.mts';

/** Collect each layer separately so later edits cannot mask earlier paths. */
export function inspectChanges(cwd: string, base?: string) {
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  let start: string;
  try {
    start = (
      base === undefined
        ? git('merge-base', 'origin/dev', 'HEAD')
        : git('rev-parse', '--verify', '--end-of-options', base + '^{commit}')
    ).trim();
    if (!/^[a-f0-9]{40,64}$/u.test(start)) throw new Error();
  } catch {
    throw new Error('invalid-base');
  }
  const diff = (...args: string[]) =>
    git('diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', ...args, '--');
  const files = [
    ...new Set(
      [
        diff(start, 'HEAD'),
        diff('--cached', 'HEAD'),
        diff(),
        git('ls-files', '--others', '--exclude-standard', '-z'),
      ]
        .flatMap((v) => v.split('\0'))
        .filter(Boolean),
    ),
  ].sort();
  return recommend(files, start);
}

const rules: [RegExp, string[], string[]][] = [
  [/^packages\/review-core\//u, ['review-core'], []],
  [/^packages\/(storage-|profile\/)/u, ['storage'], []],
  [/^packages\/review-ui\//u, ['review-ui'], ['check:theme']],
  [/^packages\/transport-http\//u, ['transport-http'], []],
  [/^packages\/transport-mcp\//u, ['transport-mcp'], []],
  [/^adapters\/dsh\//u, ['dsh'], ['build:dsh']],
  [/^apps\/site\/|^scripts\/build-site/u, ['site'], ['check:site-base', 'build:site']],
  [/^apps\/browser-extension\//u, ['browser-extension'], ['build:browser-extension']],
  [/^apps\/cospace-companion\//u, ['companion'], ['check:companion-codes']],
  [
    /^apps\/cospace-companion\/(skill|contract)\//u,
    [],
    ['check:companion-skill', 'check:companion-contract'],
  ],
  [/^packages\/locales\/|^scripts\/generate-locales/u, [], ['check:locales']],
  [/^packages\/agents\/|^scripts\/generate-agents/u, [], ['check:agents']],
  [/popup-tokens/u, [], ['check:popup-tokens']],
  [/^scripts\/(agent\/|check-)|^test\/(agent-|check-)/u, ['tooling'], []],
  [/^test\/site-/u, ['site'], []],
  [/^test\/(browser-|extension-|popup-)/u, ['browser-extension'], []],
  [/^test\/(space-|markdown-|annotation-)/u, ['review-ui'], []],
  [/^test\/mcp/u, ['transport-mcp'], []],
  [/^test\/dsh-/u, ['dsh'], []],
];

export type AcceptanceHost = 'browser-extension' | 'dsh';

export interface AcceptanceHostPlan {
  host: AcceptanceHost;
  standard: string[];
  exploratory: boolean;
  reasons: string[];
}

export interface AcceptancePlan {
  status: 'not_applicable' | 'partial' | 'planned' | 'unknown';
  /** Changed product paths that no configured real-host lane covers. */
  uncovered: string[];
  hosts: AcceptanceHostPlan[];
  reasons: string[];
}

const browserHostModules = [
  'browser-extension',
  'companion',
  'review-ui',
  'review-core',
  'transport-http',
  'transport-mcp',
] as const;

const dshHostModules = [
  'dsh',
  'review-ui',
  'review-core',
  'transport-http',
  'transport-mcp',
  'sending',
] as const;

/**
 * The storage backends and profile ownership serve one host each: IndexedDB
 * backs the extension and SQLite backs the DSH profile. They stay out of the
 * shared module lists so a backend-only change never schedules the other
 * host's lane.
 */
const browserHostPaths: [RegExp, string][] = [
  [/^packages\/storage-indexeddb\//u, 'browser IndexedDB storage'],
];
const dshHostPaths: [RegExp, string][] = [
  [/^packages\/storage-sqlite\//u, 'SQLite profile storage'],
  [/^packages\/profile\//u, 'DSH profile data'],
  [/^scripts\/migrate-/u, 'profile data migration'],
];

function pathReasons(files: string[], rules: readonly [RegExp, string][]): string[] {
  return [
    ...new Set(
      files.flatMap((file) =>
        rules.filter(([pattern]) => pattern.test(file)).map(([, reason]) => reason),
      ),
    ),
  ];
}

function reviewToolingPath(file: string): boolean {
  const parts = file.split('/');
  return (
    file.endsWith('.md') ||
    file.startsWith('docs/') ||
    file.startsWith('.agents/') ||
    file.startsWith('.github/') ||
    file.startsWith('scripts/') ||
    file.startsWith('test/') ||
    parts.includes('test') ||
    parts.includes('scripts') ||
    /^(?:package(?:-lock)?\.json|tsconfig\.json|knip\.(?:json|jsonc|ts)|(?:\.[a-z]+rc)(?:\.[a-z]+)?)$/u.test(
      file,
    )
  );
}

/** Whether one changed path feeds a configured real-host lane. */
function hostCovered(file: string): boolean {
  if (pathReasons([file], browserHostPaths).length || pathReasons([file], dshHostPaths).length)
    return true;
  const ci = prChecks([file]);
  if (ci.extension || ci.sending) return true;
  return rules.some(
    ([pattern, names]) =>
      pattern.test(file) &&
      names.some(
        (name) =>
          (browserHostModules as readonly string[]).includes(name) ||
          (dshHostModules as readonly string[]).includes(name),
      ),
  );
}

/** Suggest real-host lanes from changed modules, leaving issue-specific selection to the reviewer. */
export function acceptancePlan(
  files: string[],
  modules: readonly string[],
  ci: ReturnType<typeof prChecks>,
): AcceptancePlan {
  const browserReasons = [
    ...browserHostModules
      .filter((module) => modules.includes(module))
      .map((module) => `affected module: ${module}`),
    ...pathReasons(files, browserHostPaths),
  ];
  if (ci.extension) browserReasons.push('CI packaged extension scope');
  const dshReasons = [
    ...dshHostModules
      .filter((module) => modules.includes(module))
      .map((module) => `affected module: ${module}`),
    ...pathReasons(files, dshHostPaths),
  ];
  if (ci.sending) dshReasons.push('CI sending scope');
  if (
    files.some(
      (file) =>
        file.startsWith('packages/locales/extension/') || file.endsWith('chrome-message-map.json'),
    )
  )
    browserReasons.push('extension locale catalog');
  if (files.some((file) => file.startsWith('packages/locales/review/'))) {
    browserReasons.push('review locale catalog');
    dshReasons.push('review locale catalog');
  }
  const hosts: AcceptanceHostPlan[] = [];
  if (browserReasons.length)
    hosts.push({
      host: 'browser-extension',
      standard: [...E2E_SCENARIOS],
      exploratory: true,
      reasons: browserReasons,
    });
  if (dshReasons.length)
    hosts.push({
      host: 'dsh',
      standard: ['dsh'],
      exploratory: false,
      reasons: dshReasons,
    });
  // A planned lane never covers a product path that has no lane of its own.
  const uncovered = files.filter((file) => !reviewToolingPath(file) && !hostCovered(file));
  const reasons = hosts.map((host) => `${host.host}: ` + host.reasons.join('; '));
  if (uncovered.length) reasons.push('no configured real-host lane for: ' + uncovered.join(', '));
  else if (!hosts.length)
    reasons.push(files.length ? 'no real-host path in the diff' : 'clean tree');
  return {
    status: hosts.length
      ? uncovered.length
        ? 'partial'
        : 'planned'
      : uncovered.length
        ? 'unknown'
        : 'not_applicable',
    uncovered,
    hosts,
    reasons,
  };
}

/** Explain local recommendations while preserving all CI path decisions. */
export function recommend(files: string[], start = 'HEAD') {
  if (start !== 'HEAD' && !/^[a-f0-9]{40,64}$/u.test(start)) throw new Error('invalid-base');
  const commands = new Map<string, Set<string>>();
  const modules = new Set<string>();
  const unknown: string[] = [];
  function add(command: string, reason: string) {
    const reasons = commands.get(command) ?? new Set<string>();
    reasons.add(reason);
    commands.set(command, reasons);
  }
  function scope(name: string, reason: string) {
    if (!scopeNames.includes(name)) throw new Error('unknown-scope');
    modules.add(name);
    add('npm run check:scope -- ' + name, reason);
  }
  for (const file of files) {
    let mapped = false;
    for (const [pattern, names, scripts] of rules) {
      if (!pattern.test(file)) continue;
      mapped = true;
      for (const name of names) scope(name, file);
      for (const script of scripts) add('npm run ' + script, file);
    }
    const ci = prChecks([file]);
    if (ci.migration) scope('migration', 'CI migration: ' + file);
    if (ci.sending) scope('sending', 'CI sending: ' + file);
    if (ci.extension) {
      const reason = 'CI packaged extension and Companion: ' + file;
      add('npm run build:browser-extension', reason);
      add('cargo build --locked --manifest-path apps/cospace-companion/Cargo.toml', reason);
      add('npm run e2e:companion', reason);
    }
    if (!mapped && !Object.values(ci).some(Boolean)) {
      if (file.endsWith('.md') || file.startsWith('docs/'))
        add('git diff --check ' + start + ' --', file);
      else {
        unknown.push(file);
        add('npm run check', file);
      }
    }
  }
  const docs = (file: string) => /^(?:docs\/.*\.md|README\.md)$/u.test(file);
  const code = files.filter((file) => !docs(file));
  const components = new Set(
    code.flatMap((file) =>
      rules
        .filter(([pattern]) => pattern.test(file))
        .map(([, names, scripts]) => names[0] ?? scripts[0]),
    ),
  );
  const full =
    files.some(isProtectedPath) ||
    components.size > 1 ||
    code.some(
      (file) =>
        /^packages\/(?:storage-|profile\/|review-core\/|adapter-contract\/|agent-contract\/)/u.test(
          file,
        ) || !rules.some(([pattern]) => pattern.test(file)),
    );
  const tier = !files.length ? 'clean' : full ? 'full' : code.length ? 'focused' : 'docs';
  if (full) add('npm run check', 'workspace risk');
  else if (code.some((file) => /\.[cm]?tsx?$/u.test(file)))
    for (const name of ['typecheck', 'lint', 'format:check'])
      add('npm run ' + name, 'TypeScript changes');
  const ci = prChecks(files);
  return {
    tier,
    status: !files.length ? 'clean' : unknown.length ? 'unknown' : 'mapped',
    files,
    unknown,
    ci,
    modules: [...modules],
    acceptance: acceptancePlan(files, [...modules], ci),
    commands: [...commands].map(([command, reasons]) => ({ command, reasons: [...reasons] })),
  };
}
if (import.meta.main) {
  const args = process.argv.slice(2);
  const options = args.filter((a) => a !== '--json');
  try {
    if (options.length && !(options.length === 2 && options[0] === '--base' && options[1]))
      throw new Error('usage');
    const report = inspectChanges(process.cwd(), options[1]);
    console.log(
      args.includes('--json')
        ? JSON.stringify(report)
        : [
            report.status + ' ' + report.tier,
            ...report.commands.map((c) => c.command + '  ' + JSON.stringify(c.reasons)),
          ].join('\n'),
    );
  } catch (error) {
    const status =
      error instanceof Error && ['invalid-base', 'usage'].includes(error.message)
        ? error.message
        : 'inspection-failed';
    console.log(args.includes('--json') ? JSON.stringify({ status }) : status);
    process.exitCode = 2;
  }
}
