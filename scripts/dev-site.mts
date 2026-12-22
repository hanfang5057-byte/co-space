/**
 * Local preview server for the static site.
 *
 * Builds into a private staging directory with the offline release pin while
 * skipping local Companion downloads, serves the last successful build on
 * localhost, watches the site inputs, and reloads connected browsers after a
 * successful rebuild. The release output under `apps/site/dist` is untouched.
 *
 * Usage:
 *   npm run dev:site
 *   npm run dev:site -- --port 4173 --host 127.0.0.1
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 4173;
const LIVE_RELOAD_PATH = '/__dev_site/events';
const IGNORED_SEGMENTS = new Set(['node_modules', 'dist', '.git']);
const SOURCE_EXTENSIONS =
  /\.(?:ts|tsx|mts|cts|js|mjs|cjs|jsx|css|html|json|svg|png|webp|jpe?g|ico|sh|ps1|txt|woff2)$/i;
const WATCH_PREFIXES = ['apps/site', 'assets', 'install', 'packages/brand'];
const WATCH_FILES = new Set([
  'release/npm-version.json',
  'scripts/build-companion-assets.mts',
  'scripts/build-site.mts',
  'scripts/site-install-policy.mts',
  'scripts/sync-install-commands.mts',
  'scripts/verify-companion-assets.mts',
  'scripts/verify-companion-update.mts',
]);
const WATCH_DIRECTORIES = [
  'apps/site',
  'assets',
  'install',
  'packages/brand',
  'release',
  'scripts',
];
const USAGE = `[dev:site] usage: npm run dev:site -- [--port <port>] [--host <host>]
  --port <port>  local port to listen on (default: ${DEFAULT_PORT}; 0 picks a free port)
  --host <host>  interface to bind (default: ${DEFAULT_HOST})`;

interface DevSiteOptions {
  host: string;
  port: number;
}

type DevSiteCommand =
  { kind: 'run'; options: DevSiteOptions } | { kind: 'help' } | { kind: 'error'; message: string };

interface DevSiteServerOptions {
  directory: string;
  host?: string;
  port?: number;
}

interface DevSiteServer {
  url: string;
  host: string;
  port: number;
  setDirectory(directory: string): void;
  notifyReload(): void;
  close(): Promise<void>;
}

/** Parse the dev server's own arguments; every other convention stays npm's. */
export function parseDevSiteOptions(argv: readonly string[]): DevSiteCommand {
  const options: DevSiteOptions = { host: DEFAULT_HOST, port: DEFAULT_PORT };
  let portSeen = false;
  let hostSeen = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === '--help' || argument === '-h') return { kind: 'help' };
    if (argument === '--port' || argument.startsWith('--port=')) {
      if (portSeen) return { kind: 'error', message: '--port may be given only once' };
      const value = argument === '--port' ? argv[index + 1] : argument.slice('--port='.length);
      if (value === undefined || value === '' || value.startsWith('-')) {
        return { kind: 'error', message: '--port needs a port number' };
      }
      if (!/^\d+$/u.test(value)) {
        return { kind: 'error', message: `invalid port ${JSON.stringify(value)}` };
      }
      const port = Number(value);
      if (!Number.isSafeInteger(port) || port > 65535) {
        return { kind: 'error', message: `invalid port ${JSON.stringify(value)}` };
      }
      options.port = port;
      portSeen = true;
      if (argument === '--port') index += 1;
      continue;
    }
    if (argument === '--host' || argument.startsWith('--host=')) {
      if (hostSeen) return { kind: 'error', message: '--host may be given only once' };
      const value = argument === '--host' ? argv[index + 1] : argument.slice('--host='.length);
      if (value === undefined || value === '' || value.startsWith('-') || /\s/u.test(value)) {
        return { kind: 'error', message: '--host needs a host name or address' };
      }
      options.host = value;
      hostSeen = true;
      if (argument === '--host') index += 1;
      continue;
    }
    return { kind: 'error', message: `unknown argument ${JSON.stringify(argument)}` };
  }
  return { kind: 'run', options };
}

/** Whether a repository-relative path can change the built site. */
export function shouldRebuildSite(relativePath: string): boolean {
  const normalized = relativePath.replaceAll('\\', '/').replace(/^\.\//u, '');
  if (normalized === '' || normalized.endsWith('/')) return false;
  if (normalized.split('/').some((segment) => IGNORED_SEGMENTS.has(segment))) return false;
  if (WATCH_FILES.has(normalized)) return true;
  if (!SOURCE_EXTENSIONS.test(normalized)) return false;
  return WATCH_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

/** Add the browser live-reload client to one served HTML document. */
export function injectLiveReload(html: string): string {
  const script = `<script>new EventSource(${JSON.stringify(LIVE_RELOAD_PATH)}).onmessage=function(){location.reload()};</script>`;
  const match = /<\/body>/iu.exec(html);
  if (!match || match.index === undefined) return `${html}${script}`;
  return `${html.slice(0, match.index)}${script}${html.slice(match.index)}`;
}

function contentType(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.woff2':
      return 'font/woff2';
    case '.ico':
      return 'image/x-icon';
    case '.txt':
    case '.md':
      return 'text/plain; charset=utf-8';
    case '.sh':
      return 'text/x-shellscript; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

/** Serve one static directory with directory indexes and SSE live reload. */
export async function startDevSiteServer(options: DevSiteServerOptions): Promise<DevSiteServer> {
  let directory = path.resolve(options.directory);
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const clients = new Set<ServerResponse>();
  let closing = false;

  function handleEvents(response: ServerResponse): void {
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-content-type-options': 'nosniff',
    });
    response.write('retry: 500\n\n');
    clients.add(response);
    response.on('close', () => clients.delete(response));
  }

  function sendFile(filePath: string, request: IncomingMessage, response: ServerResponse): void {
    void (async () => {
      const type = contentType(filePath);
      const raw = await readFile(filePath);
      const body = type.startsWith('text/html')
        ? Buffer.from(injectLiveReload(raw.toString('utf8')))
        : raw;
      response.writeHead(200, {
        'content-type': type,
        'content-length': String(body.length),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      response.end(request.method === 'HEAD' ? undefined : body);
    })().catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' });
      response.end('Method Not Allowed');
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? '/', `http://${host}`);
    } catch {
      response.writeHead(400);
      response.end('Bad Request');
      return;
    }
    if (url.pathname === LIVE_RELOAD_PATH) {
      handleEvents(response);
      return;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(url.pathname);
    } catch {
      response.writeHead(400);
      response.end('Bad Request');
      return;
    }
    const target = path.resolve(directory, decoded.replace(/^\/+/u, ''));
    if (target !== directory && !target.startsWith(`${directory}${path.sep}`)) {
      response.writeHead(404);
      response.end('Not Found');
      return;
    }
    let info = await stat(target).catch(() => null);
    if (!info) {
      response.writeHead(404);
      response.end('Not Found');
      return;
    }
    if (info.isDirectory()) {
      if (!url.pathname.endsWith('/')) {
        response.writeHead(308, { location: `${url.pathname}/${url.search}` });
        response.end();
        return;
      }
      const index = path.join(target, 'index.html');
      info = await stat(index).catch(() => null);
      if (!info?.isFile()) {
        response.writeHead(404);
        response.end('Not Found');
        return;
      }
      sendFile(index, request, response);
      return;
    }
    if (!info.isFile()) {
      response.writeHead(404);
      response.end('Not Found');
      return;
    }
    sendFile(target, request, response);
  }

  const server = createServer((request, response) => {
    void handleRequest(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  const keepAlive = setInterval(() => {
    for (const client of clients) client.write(': keep-alive\n\n');
  }, 15_000);
  keepAlive.unref();

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  }).catch((error: unknown) => {
    clearInterval(keepAlive);
    throw error;
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    clearInterval(keepAlive);
    server.close();
    throw new Error('dev:site server did not bind to a TCP port');
  }
  const displayHost = host.includes(':') ? `[${host}]` : host;
  return {
    url: `http://${displayHost}:${address.port}/`,
    host,
    port: address.port,
    setDirectory(nextDirectory: string) {
      directory = path.resolve(nextDirectory);
    },
    notifyReload() {
      if (closing) return;
      for (const client of clients) client.write('data: reload\n\n');
    },
    async close() {
      if (closing) return;
      closing = true;
      clearInterval(keepAlive);
      for (const client of clients) client.end();
      clients.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}

function runBuild(
  outputDirectory: string,
  registerChild: (child: ChildProcess | undefined) => void,
): Promise<boolean> {
  console.log('[dev:site] Building site...');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (succeeded: boolean) => {
      if (settled) return;
      settled = true;
      registerChild(undefined);
      resolve(succeeded);
    };
    const child = spawn(
      process.execPath,
      [
        path.join(root, 'scripts/build-site.mts'),
        '--offline',
        '--skip-companion-downloads',
        '--output',
        outputDirectory,
      ],
      {
        cwd: root,
        env: process.env,
        stdio: 'inherit',
      },
    );
    registerChild(child);
    child.once('error', (error: Error) => {
      console.error(`[dev:site] build failed to start: ${error.message}`);
      finish(false);
    });
    child.once('close', (code) => finish(code === 0));
  });
}

function watchSiteSources(onChange: () => void): FSWatcher[] {
  const watchers: FSWatcher[] = [];
  for (const relative of WATCH_DIRECTORIES) {
    const directory = path.join(root, relative);
    if (!existsSync(directory)) continue;
    const watcher = watch(directory, { recursive: true }, (_event, filename) => {
      if (typeof filename !== 'string' || filename === '') return;
      const changed = path.relative(root, path.resolve(directory, filename));
      if (shouldRebuildSite(changed)) onChange();
    });
    watcher.on('error', (error: Error) => {
      console.error(`[dev:site] watcher error: ${error.message}`);
    });
    watchers.push(watcher);
  }
  return watchers;
}

async function main(): Promise<void> {
  const command = parseDevSiteOptions(process.argv.slice(2));
  if (command.kind === 'help') {
    console.log(USAGE);
    return;
  }
  if (command.kind === 'error') {
    console.error(`[dev:site] ${command.message}`);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const previewRoot = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-site-'));
  let server: DevSiteServer;
  try {
    server = await startDevSiteServer({
      directory: path.join(previewRoot, 'pending'),
      host: command.options.host,
      port: command.options.port,
    });
  } catch (error: unknown) {
    await rm(previewRoot, { recursive: true, force: true }).catch(() => {});
    console.error(
      `[dev:site] could not start server: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
    return;
  }

  let stopping = false;
  let queued = false;
  let debounce: NodeJS.Timeout | undefined;
  let buildNumber = 0;
  let activeDirectory: string | undefined;
  let activeChild: ChildProcess | undefined;
  let rebuildTask: Promise<void> | undefined;
  const buildOnce = async (): Promise<void> => {
    if (stopping) return;
    const outputDirectory = path.join(previewRoot, `build-${++buildNumber}`);
    await mkdir(outputDirectory, { recursive: true });
    const succeeded = await runBuild(outputDirectory, (child) => {
      activeChild = child;
    });
    if (stopping) {
      await rm(outputDirectory, { recursive: true, force: true }).catch(() => {});
      return;
    }
    if (!succeeded) {
      await rm(outputDirectory, { recursive: true, force: true }).catch(() => {});
      console.error('[dev:site] Build failed; waiting for another change.');
      return;
    }
    const previous = activeDirectory;
    activeDirectory = outputDirectory;
    server.setDirectory(outputDirectory);
    server.notifyReload();
    if (previous) void rm(previous, { recursive: true, force: true }).catch(() => {});
  };
  const runRebuild = (): Promise<void> => {
    if (stopping) return Promise.resolve();
    if (rebuildTask) {
      queued = true;
      return rebuildTask;
    }
    const task = (async () => {
      try {
        do {
          queued = false;
          await buildOnce();
        } while (queued && !stopping);
      } finally {
        rebuildTask = undefined;
      }
    })();
    rebuildTask = task;
    return task;
  };
  const schedule = (): void => {
    if (stopping) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = undefined;
      void runRebuild();
    }, 120);
  };
  const watchers = watchSiteSources(schedule);

  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    if (debounce) clearTimeout(debounce);
    for (const watcher of watchers) watcher.close();
    const child = activeChild;
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      child.kill('SIGTERM');
      const timedOut = new Promise<'timeout'>((resolve) => {
        setTimeout(() => resolve('timeout'), 3_000);
      });
      if ((await Promise.race([closed, timedOut])) === 'timeout') {
        child.kill('SIGKILL');
        await closed;
      }
    }
    await rebuildTask?.catch(() => {});
    await server.close();
    await rm(previewRoot, { recursive: true, force: true }).catch(() => {});
    console.log('\n[dev:site] stopped.');
  };
  const shutdown = (): void => {
    void stop().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(
          `[dev:site] shutdown failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        process.exit(1);
      },
    );
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  console.log(`[dev:site] Serving ${server.url}`);
  console.log(`[dev:site] Chinese: ${server.url} English: ${new URL('en/', server.url).href}`);
  console.log('[dev:site] Watching site sources; edits rebuild and reload the browser.');
  await runRebuild();
  if (!stopping && !activeDirectory) {
    console.error('[dev:site] Initial build failed; waiting for changes.');
  }
}

if (import.meta.main) await main();
