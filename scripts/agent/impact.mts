import { execFileSync } from 'node:child_process';
import { isProtectedPath } from './pr-guard.mts';
import { prChecks } from '../check-pr-scope.mts';
import { scopeNames } from '../check-scope.mts';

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
  return {
    tier,
    status: !files.length ? 'clean' : unknown.length ? 'unknown' : 'mapped',
    files,
    unknown,
    ci: prChecks(files),
    modules: [...modules],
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
