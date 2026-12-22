/** Passive stdio observer for a supervised, disposable macOS client run.
 * Only the installed client issues requests. Never persist frames or client logs.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { record } from './cdp-page.mts';

export type Client = 'codex' | 'workbuddy';
type Event = 'configured' | 'discovered' | 'created' | 'read' | 'recovered';
export const synthetic = 'CoSpace acceptance document';
const script = fileURLToPath(import.meta.url);
export function desktopLock(base: string) {
  const db = new DatabaseSync(path.join(base, 'desktop.sqlite'));
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch {
    db.close();
    throw new Error('desktop_busy');
  }
  return () => db.close();
}

export function clientConfig(client: Client, home: string, binary: string, marker: string) {
  const folder = path.join(home, '.' + client);
  mkdirSync(folder, { mode: 0o700 });
  const file = path.join(folder, client === 'codex' ? 'config.toml' : 'mcp.json');
  const command = process.execPath;
  const args = [script, client, home, binary, marker];
  const content =
    client === 'codex'
      ? '[mcp_servers.cospace]\ncommand = ' +
        JSON.stringify(command) +
        '\nargs = ' +
        JSON.stringify(args) +
        '\n'
      : JSON.stringify({ mcpServers: { cospace: { command, args } } });
  writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
  return file;
}

export function observe(
  client: Client,
  marker: string,
  emit: (event: Event, id?: string) => void,
  previous?: string,
) {
  const pending = new Map<unknown, Record<string, unknown>>();
  let configured = false;
  let discovered = false;
  let document = previous;
  return (direction: 'in' | 'out', frame: unknown) => {
    const row = record(frame);
    if (!row || !(typeof row.id === 'number' || typeof row.id === 'string')) return;
    if (direction === 'in') {
      if (pending.size < 64) pending.set(row.id, row);
      return;
    }
    const request = pending.get(row.id);
    pending.delete(row.id);
    const result = record(row.result);
    if (!request || !result || row.error || result.isError) return;
    const params = record(request.params);
    if (request.method === 'initialize') {
      const name = record(params?.clientInfo)?.name;
      if (
        typeof name === 'string' &&
        new RegExp('^' + client + '(?:[-_ ].*)?$', 'i').test(name) &&
        typeof result.protocolVersion === 'string'
      ) {
        configured = true;
        emit('configured');
      }
    } else if (configured && request.method === 'tools/list' && Array.isArray(result.tools)) {
      const names = result.tools.map((t) => record(t)?.name);
      if (names.includes('space_document_create') && names.includes('space_document_read')) {
        discovered = true;
        emit('discovered');
      }
    } else if (discovered && request.method === 'tools/call' && Array.isArray(result.content)) {
      const args = record(params?.arguments);
      const text = result.content
        .map((part) => record(part)?.text)
        .filter((t) => typeof t === 'string')
        .join('');
      if (!document && params?.name === 'space_document_create' && args?.text === marker) {
        const id = record(JSON.parse(text))?.id;
        if (typeof id === 'string' && /^[\w-]{1,128}$/.test(id)) {
          document = id;
          emit('created', id);
        }
      } else if (document && params?.name === 'space_document_read' && args?.id === document) {
        const snapshot = record(JSON.parse(text));
        if (snapshot?.id === document && snapshot.content === marker)
          emit(previous ? 'recovered' : 'read', document);
      }
    }
  };
}

function relay() {
  const [client, home, binary, marker] = process.argv.slice(2);
  if (
    (client !== 'codex' && client !== 'workbuddy') ||
    !home ||
    !binary ||
    !marker ||
    !path.isAbsolute(home) ||
    !path.isAbsolute(binary)
  )
    throw new Error('invalid_setup');
  const previous = existsSync(path.join(home, 'restart'))
    ? readFileSync(path.join(home, 'created'), 'utf8')
    : undefined;
  const accept = observe(
    client,
    marker,
    (event, id) => {
      const file = path.join(home, previous ? 'restart-' + event : event);
      if (!existsSync(file)) writeFileSync(file, id ?? 'ok', { flag: 'wx', mode: 0o600 });
    },
    previous,
  );
  const child = spawn(binary, ['mcp', '--agent', client], {
    env: {
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      XDG_DATA_HOME: path.join(home, '.local/share'),
      COSPACE_BROWSER_PROFILE: 'run',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.on('error', () => process.exit(1));
  child.stdin.on('error', () => child.kill());
  process.stdout.on('error', () => child.kill());
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
    process.once(signal, () => child.kill());
  child.on('close', (code) => process.exit(code ?? 1));
  const timer = setTimeout(() => child.kill(), 600000);
  timer.unref();
  for (const [direction, stream] of [
    ['in', process.stdin],
    ['out', child.stdout],
  ] as const) {
    createInterface({ input: stream }).on('line', (line) => {
      try {
        accept(direction, JSON.parse(line));
      } catch {
        child.kill();
      }
    });
  }
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
}
if (process.argv[1] === script) {
  try {
    relay();
  } catch {
    process.exitCode = 1;
  }
}

export function preflight(client: Client) {
  const executable =
    client === 'codex'
      ? '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
      : '/Applications/WorkBuddy.app/Contents/MacOS/Electron';
  const base = { client, platform: process.platform, version: 'unknown' };
  function blocked(reason: string): never {
    console.log(JSON.stringify({ ...base, status: 'blocked', reason }));
    process.exit(2);
  }
  if (process.platform !== 'darwin') blocked('unsupported_platform');
  if (!existsSync(executable)) blocked('client_missing');
  const home = mkdtempSync('/tmp/csa-version-');
  try {
    const options = {
      cwd: home,
      env: { HOME: home, CODEX_HOME: home, PATH: '/usr/bin:/bin' },
      timeout: 5000,
      encoding: 'utf8' as const,
    };
    const result =
      client === 'codex'
        ? spawnSync(executable, ['--version'], options)
        : spawnSync(
            '/usr/libexec/PlistBuddy',
            [
              '-c',
              'Print :CFBundleShortVersionString',
              '/Applications/WorkBuddy.app/Contents/Info.plist',
            ],
            options,
          );
    const version = result.stdout?.trim().replace(/^codex-cli /, '');
    if (result.status !== 0 || !version || !/^\d+\.\d+\.\d+(?:-alpha[.\d]+)?$/.test(version))
      base.version = 'unknown';
    else base.version = version;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  if (base.version === 'unknown') blocked('client_missing');
  if (
    process.env.COSPACE_SUPERVISED_CLIENT !== '1' ||
    process.env.COSPACE_DISPOSABLE_ACCOUNT !== userInfo().username ||
    !process.stdin.isTTY
  )
    blocked('isolation_required');
  if (!process.env.COSPACE_E2E_CHROME) blocked('browser_missing');
  return { base, executable, blocked };
}
