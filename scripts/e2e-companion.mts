/**
 * End-to-end check of the Rust Companion and the browser extension.
 *
 * Everything runs in a disposable HOME and browser profile: the extension is
 * loaded unpacked, its Native Messaging host is registered, an MCP client calls
 * a tool through the live bridge, and the run repeats the call after the browser
 * is killed to prove the offline path and the reconnect path.
 *
 * Requirements (CI installs them, a developer points at them):
 *   COSPACE_E2E_CHROME     Chrome for Testing or Chromium that accepts
 *                          `--load-extension` (branded Chrome ignores it).
 *   COSPACE_E2E_COMPANION  built Companion binary (default: debug target).
 *   COSPACE_E2E_EXTENSION  unpacked extension directory.
 *
 * The script never touches the user's real profile: HOME, user-data-dir and the
 * extension's storage all live under one temporary directory.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const chromePath = process.env.COSPACE_E2E_CHROME;
const companion = path.resolve(
  process.env.COSPACE_E2E_COMPANION ??
    path.join(root, 'apps/cospace-companion/target/debug/cospace-companion'),
);
const extension = path.resolve(
  process.env.COSPACE_E2E_EXTENSION ?? path.join(root, 'apps/browser-extension/dist/unpacked'),
);
const profile = 'e2e';
const hostName = 'com.cospace.review_bridge';

if (!chromePath)
  throw new Error('COSPACE_E2E_CHROME must point at a browser that loads unpacked extensions');

const failures: string[] = [];
const log = (message: string) => console.log(`e2e: ${message}`);

async function waitFor<T>(
  label: string,
  timeoutMs: number,
  probe: () => Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe().catch(() => undefined);
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** Extension ID derived from the manifest `key`, the same way Chrome does it. */
function extensionId(key: string): string {
  const digest = createHash('sha256').update(Buffer.from(key, 'base64')).digest('hex').slice(0, 32);
  return [...digest].map((hex) => String.fromCharCode(97 + Number.parseInt(hex, 16))).join('');
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Minimal newline-delimited JSON-RPC client for `cospace-companion mcp`. */
class McpClient {
  private readonly child: ChildProcess;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, (value: Record<string, unknown>) => void>();
  private exited: string | undefined;

  constructor(home: string) {
    this.child = spawn(companion, ['mcp'], {
      env: { ...process.env, HOME: home, COSPACE_BROWSER_PROFILE: profile },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk;
      for (let end = this.buffer.indexOf('\n'); end >= 0; end = this.buffer.indexOf('\n')) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line) as { id?: number };
        if (message.id === undefined) continue;
        this.pending.get(message.id)?.(message as Record<string, unknown>);
        this.pending.delete(message.id);
      }
    });
    this.child.once('exit', (code) => {
      this.exited = `companion exited with ${code}`;
      for (const resolve of this.pending.values()) resolve({ error: { message: this.exited } });
      this.pending.clear();
    });
  }

  async request(
    method: string,
    params?: unknown,
    timeoutMs = 20_000,
  ): Promise<Record<string, unknown>> {
    if (this.exited) throw new Error(this.exited);
    const id = this.nextId++;
    const message = JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params }),
    });
    this.child.stdin?.write(`${message}\n`);
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  }

  async notify(method: string): Promise<void> {
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  }

  close(): void {
    this.child.kill();
  }
}

interface CallResult {
  isError?: boolean;
  text: string;
  structured: unknown;
}

function callResult(response: Record<string, unknown>): CallResult {
  const result = response.result as
    { isError?: boolean; content?: { text?: string }[]; structuredContent?: unknown } | undefined;
  if (!result) throw new Error(`MCP call failed: ${JSON.stringify(response.error ?? response)}`);
  return {
    isError: result.isError === true,
    text: result.content?.map((part) => part.text ?? '').join('') ?? '',
    structured: result.structuredContent,
  };
}

const home = await mkdtemp(path.join(tmpdir(), 'cospace-e2e-'));
const chromeLog = path.join(home, 'chrome.log');
const userData = path.join(home, 'chrome-profile');
const socket = path.join(home, '.cospace-browser-bridge', profile, 'bridge.sock');
const manifestSource = path.join(extension, 'manifest.json');
const manifest: unknown = JSON.parse(await readFile(manifestSource, 'utf8'));
if (
  typeof manifest !== 'object' ||
  manifest === null ||
  !('key' in manifest) ||
  typeof manifest.key !== 'string'
)
  throw new Error('The unpacked manifest has no key');
const id = extensionId(manifest.key);

let chrome: ChildProcess | undefined;
let mcp: McpClient | undefined;

async function startBrowser(): Promise<void> {
  const port = await freePort();
  const logFd = openSync(chromeLog, 'a');
  chrome = spawn(
    chromePath as string,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${userData}`,
      `--load-extension=${extension}`,
      `--disable-extensions-except=${extension}`,
      `--remote-debugging-port=${port}`,
      'about:blank',
    ],
    {
      env: { ...process.env, HOME: home, COSPACE_BROWSER_PROFILE: profile },
      stdio: ['ignore', logFd, logFd],
    },
  );
  chrome.once('exit', () => {
    closeSync(logFd);
    chrome = undefined;
  });
  await waitFor('the bridge socket', 30_000, async () =>
    (await exists(socket)) ? true : undefined,
  );
}

async function stopBrowser(): Promise<void> {
  chrome?.kill('SIGKILL');
  chrome = undefined;
  // The host exits when its stdin closes; wait for the socket to disappear so the
  // next assertion cannot accidentally talk to the old process.
  await waitFor('the host to exit', 15_000, async () =>
    (await exists(socket)) ? undefined : true,
  );
}

try {
  log(`extension ${id}`);
  await mkdir(userData, { recursive: true });

  // Register the host the way the installer does, then place the manifest where a
  // custom user-data-dir is searched first.
  const install = spawnSync(
    companion,
    ['install-host', '--browser', 'chrome', '--extension-id', id],
    { env: { ...process.env, HOME: home, COSPACE_BROWSER_PROFILE: profile }, encoding: 'utf8' },
  );
  if (install.status !== 0)
    throw new Error(`install-host failed: ${install.stderr || install.stdout}`);
  const installed = path.join(
    home,
    '.config/google-chrome/NativeMessagingHosts',
    `${hostName}.json`,
  );
  const target = path.join(userData, 'NativeMessagingHosts', `${hostName}.json`);
  await mkdir(path.dirname(target), { recursive: true });
  await cp(installed, target);

  await startBrowser();
  log('browser is up and the host registered');

  mcp = new McpClient(home);
  const init = await mcp.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'cospace-e2e', version: '0' },
  });
  if (!(init.result as { capabilities?: unknown } | undefined)?.capabilities)
    throw new Error('initialize returned no capabilities');
  await mcp.notify('notifications/initialized');
  log('MCP initialized');

  const created = callResult(
    await mcp.request('tools/call', {
      name: 'space_document_create',
      arguments: { text: '# E2E\n\nhello from the end-to-end check' },
    }),
  );
  if (created.isError) throw new Error(`create failed: ${created.text}`);
  const document = JSON.parse(created.text) as { id?: string };
  if (typeof document.id !== 'string') throw new Error(`create returned no id: ${created.text}`);
  log(`created ${document.id}`);

  const read = callResult(
    await mcp.request('tools/call', {
      name: 'space_document_read',
      arguments: { id: document.id },
    }),
  );
  if (read.isError || !read.text.includes('hello from the end-to-end check'))
    throw new Error(`read did not return the document: ${read.text}`);
  log('read the document back through the bridge');

  await stopBrowser();
  const offline = callResult(
    await mcp.request('tools/call', {
      name: 'space_document_read',
      arguments: { id: document.id },
    }),
  );
  if (!offline.isError || !offline.text.includes('EXTENSION_OFFLINE'))
    throw new Error(`offline call did not report EXTENSION_OFFLINE: ${offline.text}`);
  log('offline call reported EXTENSION_OFFLINE');

  await startBrowser();
  const reconnected = callResult(
    await mcp.request('tools/call', {
      name: 'space_document_read',
      arguments: { id: document.id },
    }),
  );
  if (reconnected.isError || !reconnected.text.includes('hello from the end-to-end check'))
    throw new Error(`reconnected call failed: ${reconnected.text}`);
  log('reconnected and read the document again');

  mcp.close();
  mcp = undefined;
  log('all assertions passed');
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
  console.error(`e2e failed: ${failures[0]}`);
  const logTail = await readFile(chromeLog, 'utf8').catch(() => '');
  if (logTail) console.error(`chrome log tail:\n${logTail.slice(-4000)}`);
  throw error;
} finally {
  mcp?.close();
  chrome?.kill('SIGKILL');
  await rm(home, { recursive: true, force: true }).catch(() => {});
}
