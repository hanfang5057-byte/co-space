import { spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { record } from './github.mts';

function probe(binary: string, ...args: string[]) {
  const result = spawnSync(binary, args, {
    encoding: 'utf8',
    timeout: 30000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
  });
  return { ok: result.status === 0, out: result.stdout?.trim() ?? '', error: result.stderr ?? '' };
}
function dshAvailable() {
  return [
    process.env.COSPACE_DSH_INSTALL,
    process.env.DSH_INSTALL_DIR,
    '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli',
  ].some((dir) => {
    if (!dir) return false;
    try {
      const pkg = record(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')));
      return (
        typeof pkg.name === 'string' &&
        pkg.name.startsWith('@deepseek-ai/dsh') &&
        typeof pkg.version === 'string'
      );
    } catch {
      return false;
    }
  });
}
/** Classify the test directory without returning its path. */
export function tempStatus(dir: string) {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
    if (statSync(dir).isDirectory()) return realpathSync(dir) === resolve(dir) ? 'ok' : 'alias';
  } catch {
    /* Report a fixed hint below. */
  }
  return 'unavailable';
}
function minimum(version: string, major: number, minor: number, patch = 0) {
  const [a = 0, b = 0, c = 0] = version.split('.').map(Number);
  return a > major || (a === major && (b > minor || (b === minor && c >= patch)));
}

/** Probe the worker environment without exposing subprocess output. */
export function diagnose(
  args: string[],
  run = probe,
  node = process.versions.node,
  dsh = dshAvailable(),
  temp = tempStatus(tmpdir()),
) {
  const checks: { name: string; status: 'ok' | 'blocked' | 'optional'; hint: string }[] = [];
  function check(name: string, ok: boolean, hint: string, required = true) {
    checks.push({
      name,
      status: ok ? 'ok' : required ? 'blocked' : 'optional',
      hint: ok ? '' : hint,
    });
    return ok;
  }
  check(
    'arguments',
    args.every((a) => ['--json', '--companion', '--dsh', '--install'].includes(a)),
    'Use --json, --companion, --dsh or --install.',
  );
  check('node', minimum(node, 22, 22, 2), 'Select Node 22.22.2 or later.');
  for (const tool of ['npm', 'git', 'gh'])
    check(tool, run(tool, '--version').ok, 'Install ' + tool + ' and check PATH.');
  const origin = run('git', 'remote', 'get-url', 'origin');
  const repo =
    origin.ok &&
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)hanfang5057-byte\/co-space(?:\.git)?\/?$/iu.test(
      origin.out,
    );
  check('origin', repo, 'Open the hanfang5057-byte/co-space checkout.');
  check(
    'origin/dev',
    run('git', 'rev-parse', '--verify', 'refs/remotes/origin/dev^{commit}').ok,
    'Fetch origin dev.',
  );
  function remote(name: string, result: ReturnType<typeof probe>, hint: string) {
    const reason =
      /network|timeout|connection|dial tcp|resolve host|error connecting|TLS handshake/iu.test(
        result.error,
      )
        ? 'Check network access to GitHub.'
        : /401|bad credentials|gh auth login|not logged|authentication token/iu.test(result.error)
          ? 'Refresh GitHub credentials with gh auth login.'
          : hint;
    return check(name, result.ok, reason);
  }
  if (
    repo &&
    checks.find((c) => c.name === 'gh')?.status === 'ok' &&
    remote('authentication', run('gh', 'api', 'user', '--jq', '.login'), 'Check gh auth status.')
  ) {
    const target = run('gh', 'repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner');
    if (
      remote(
        'repository',
        { ...target, ok: target.ok && target.out.toLowerCase() === 'hanfang5057-byte/co-space' },
        'Check gh repository selection and permissions.',
      ) &&
      remote(
        'labels',
        run(process.execPath, 'scripts/agent/labels.mts', '--check'),
        'Check label access and npm run check:agent-labels.',
      )
    ) {
      const queue = run(process.execPath, 'scripts/agent/batch.mts', 'plan', '1');
      if (remote('queue', queue, 'Check issue and pull request access.')) {
        let data: unknown;
        try {
          data = JSON.parse(queue.out);
        } catch {
          /* Invalid output must not appear empty. */
        }
        if (
          check('queue-response', Array.isArray(data), 'Check batch planner output.') &&
          Array.isArray(data)
        )
          check(data.length ? 'eligible' : 'empty', true, '');
      }
    }
  }
  const rust = run('rustc', '--version');
  check(
    'rust',
    rust.ok && minimum(rust.out.split(' ')[1] ?? '', 1, 85) && run('cargo', '--version').ok,
    'Select Rust 1.85+ and Cargo.',
    args.includes('--companion'),
  );
  check('dsh', dsh, 'Point COSPACE_DSH_INSTALL at the DSH package.', args.includes('--dsh'));
  check(
    'temporary-directory',
    temp === 'ok',
    temp === 'alias'
      ? 'Use TMPDIR="$(realpath "$TMPDIR")" for installation tests.'
      : 'Select a writable TMPDIR.',
    args.includes('--install'),
  );
  return { blocked: checks.some((c) => c.status === 'blocked'), checks };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const report = diagnose(args);
  console.log(
    args.includes('--json')
      ? JSON.stringify(report)
      : report.checks.map((c) => [c.status, c.name, c.hint].join(' ').trim()).join('\n'),
  );
  if (report.blocked) process.exitCode = 1;
}
