/** One real DSH web profile, restarted in sequence. No host output leaves this process. */
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  lstatSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const root = path.resolve(import.meta.dirname, '..');
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
function sourceHost() {
  const cwd = process.env.COSPACE_DSH_INSTALL;
  if (
    !cwd ||
    !existsSync(path.join(cwd, 'node_modules/tsx')) ||
    !path.isAbsolute(cwd) ||
    !existsSync(path.join(cwd, 'apps/cli/src/bin.ts'))
  )
    return;
  const manifest: unknown = JSON.parse(
    readFileSync(path.join(cwd, 'apps/cli/package.json'), 'utf8'),
  );
  if (
    !record(manifest) ||
    manifest.name !== '@deepseek-ai/dsh' ||
    typeof manifest.version !== 'string' ||
    !/^\d+\.\d+\.\d+[-.a-zA-Z0-9]*$/u.test(manifest.version)
  )
    return;
  return { cwd, version: manifest.version };
}

function checked(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: 'ignore',
    timeout: 90000,
    killSignal: 'SIGKILL',
  });
  if (result.status !== 0) throw new Error('command_failed');
}

function prepare(dir: string, sha: string, cwd: string, env: NodeJS.ProcessEnv) {
  const build = path.join(dir, 'build');
  const archive = path.join(dir, 'source.tar');
  mkdirSync(build);
  checked('git', ['archive', '--output=' + archive, sha], root, env);
  checked('tar', ['-xf', archive], build, env);
  symlinkSync(path.join(root, 'node_modules'), path.join(build, 'node_modules'), 'dir');
  checked('npm', ['run', 'verify:dsh-package'], build, { ...env, COSPACE_BUILD_VERSION: sha });
  const dist = path.join(build, 'adapters/dsh/dist');
  checked(
    process.execPath,
    ['--import', 'tsx/esm', 'apps/cli/src/bin.ts', 'web', '--help'],
    cwd,
    env,
  );
  const profile = path.join(dir, '.dsh/profiles/web');
  const file = path.join(profile, 'package.json');
  const pkg: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (
    !record(pkg) ||
    !record(pkg.dsh) ||
    !record(pkg.dsh.profile) ||
    !Array.isArray(pkg.dsh.profile.bundles) ||
    !record(pkg.dependencies)
  )
    throw new Error('invalid_profile');
  pkg.dsh.profile.bundles.push('dsh-plugin-space');
  pkg.dependencies['dsh-plugin-space'] = 'link:' + dist;
  mkdirSync(path.join(profile, 'node_modules'), { recursive: true });
  symlinkSync(dist, path.join(profile, 'node_modules/dsh-plugin-space'), 'dir');
  writeFileSync(file, JSON.stringify(pkg));
}

type Call = (method: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
async function session(url: URL): Promise<Call> {
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  const cookie = response.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
  if (!cookie || response.status !== 303) throw new Error('auth_failed');
  return async (method, args) => {
    const res = await fetch(url.origin + '/cospace-api', {
      method: 'POST',
      headers: { cookie, origin: url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ method, args }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    const data: unknown = await res.json();
    if (!res.ok || !record(data) || !record(data.result)) throw new Error('plugin_request_failed');
    return data.result;
  };
}

async function withHost(
  cwdForRun: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  verify: (call: Call) => Promise<void>,
) {
  // A private preload also stops this child when the CLI is killed without a signal handler.
  const monitor =
    'data:text/javascript,' +
    encodeURIComponent(
      'const parent=process.ppid;setInterval(()=>{if(process.ppid!==parent||process.ppid===1)process.exit(1)},500).unref()',
    );
  const child = spawn(
    process.execPath,
    [
      '--import',
      monitor,
      '--import',
      'tsx/esm',
      'apps/cli/src/bin.ts',
      'web',
      '--no-open',
      '--host',
      '127.0.0.1',
      '--port',
      '0',
    ],
    { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const closed = once(child, 'close');
  const pidFile = path.join(cwdForRun, 'host.pid');
  const stop = () => child.kill('SIGTERM');
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const timeout = AbortSignal.timeout(60000);
  try {
    writeFileSync(pidFile, String(child.pid), { mode: 0o600, flag: 'wx' });
    const entry = await new Promise<URL>((resolve, reject) => {
      let buffer = '';
      const fail = () => reject(new Error('boot_failed'));
      timeout.addEventListener('abort', fail, { once: true });
      void closed.then(fail, fail);
      child.stdout.on('data', (chunk: Buffer) => {
        buffer = (buffer + chunk.toString()).slice(-16384);
        const line = /(?:^|\n)dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S+)\r?\n/u.exec(buffer)?.[1];
        if (line) {
          buffer = '';
          resolve(new URL(line));
        }
      });
    });
    await verify(await session(entry));
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    stop();
    if (!(await Promise.race([closed, delay(5000, null, { ref: false })]))) {
      child.kill('SIGKILL');
      await closed;
    }
    rmSync(pidFile, { force: true });
  }
}

// After SIGKILL only the private run marker authorizes removal. Never signal
// a PID read from a file, even if it belongs to the current user.
/** Reclaim an interrupted DSH run after its parent watchdog has stopped the host. */
export function cleanDsh(dir: string, sha: string) {
  const home = dir + '.dsh';
  if (!existsSync(home)) return 'absent';
  const info = lstatSync(home);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0 ||
    readFileSync(path.join(home, 'owner'), 'utf8') !== sha
  )
    return 'owner_mismatch';
  const pidFile = path.join(home, 'host.pid');
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid < 1) return 'owner_mismatch';
    try {
      process.kill(pid, 0);
      return 'host_busy';
    } catch (error) {
      if (!record(error) || error.code !== 'ESRCH') return 'host_busy';
    }
  }
  rmSync(home, { recursive: true, force: true });
  return 'cleaned';
}

/** Run under the acceptance CLI's per-identity exclusive lock. */
export async function dshAcceptance(dir: string, sha: string) {
  const host = sourceHost();
  if (!host) return { status: 'blocked', reason: 'missing_dsh_source' } as const;
  const revision = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 5000,
  });
  if (revision.status !== 0 || revision.stdout.trim() !== sha)
    return { status: 'blocked', reason: 'revision_mismatch' } as const;
  const home = dir + '.dsh';
  if (existsSync(home)) return { status: 'blocked', reason: 'cleanup_required' } as const;
  mkdirSync(home, { mode: 0o700 });
  writeFileSync(path.join(home, 'owner'), sha, { flag: 'wx', mode: 0o600 });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    DSH_HOME: path.join(home, '.dsh'),
    COSPACE_WEB_HOME: path.join(home, 'data'),
    TMPDIR: home,
  };
  const assertions: string[] = [];
  let phase = 'prepare';
  try {
    prepare(home, sha, host.cwd, env);
    const content = '# CoSpace 验收 📝 ' + randomUUID();
    let docId = '';
    phase = 'start';
    await withHost(home, host.cwd, env, async (call) => {
      phase = 'create';
      const created = await call('createDocument', {
        content: '# Acceptance',
        operationId: randomUUID(),
        baseTreeRevision: 0,
      });
      if (typeof created.id !== 'string' || !Number.isSafeInteger(created.version))
        throw new Error('bad_receipt');
      docId = created.id;
      assertions.push(phase);
      phase = 'edit';
      const updated = await call('updateDocument', {
        docId,
        baseVersion: created.version,
        operationId: randomUUID(),
        content,
      });
      if (updated.content !== content) throw new Error('edit_failed');
      assertions.push(phase);
      phase = 'read';
      if ((await call('readDocument', { docId })).content !== content)
        throw new Error('read_failed');
      assertions.push(phase);
    });
    phase = 'restart';
    await withHost(home, host.cwd, env, async (call) => {
      if ((await call('readDocument', { docId })).content !== content)
        throw new Error('restart_failed');
      assertions.push(phase);
    });
    return {
      status: 'passed',
      reason: 'persisted_after_restart',
      hostVersion: host.version,
      checks: assertions,
    } as const;
  } catch {
    return {
      status: 'failed',
      reason: phase + '_failed',
      hostVersion: host.version,
      checks: assertions,
    } as const;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
