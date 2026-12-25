/**
 * Scenario checks of the Rust Companion and the browser extension.
 *
 * Every run reuses the disposable Chromium environment from `scripts/acceptance.mts`:
 * the extension is loaded unpacked, its Native Messaging host is registered, an MCP
 * client calls tools through the live bridge, and each selected scenario prepares
 * its own synthetic documents. Select scenarios with `--scenario name` or
 * `COSPACE_E2E_SCENARIO`; the default runs the complete sequence.
 *
 * Supervised client run on a disposable macOS account only, with all personal
 * clients closed. Set COSPACE_SUPERVISED_CLIENT=1 and COSPACE_DISPOSABLE_ACCOUNT
 * to the dedicated short account name. Run with --client codex or --client workbuddy.
 * If asked to sign in, quit. Otherwise use the client's CoSpace tools to create
 * a document containing exactly “CoSpace acceptance document”, read by raw id,
 * retain the id privately and quit. On automatic relaunch read the same id and
 * quit. Retain only the final JSON line. Never record the interactive terminal.
 *
 * Requirements (CI installs them, a developer points at them):
 *   COSPACE_E2E_CHROME     Chrome for Testing or Chromium that accepts
 *                          `--load-extension` (branded Chrome ignores it).
 *   COSPACE_E2E_COMPANION  built Companion binary (default: debug target).
 *   COSPACE_E2E_EXTENSION  unpacked extension directory.
 *   COSPACE_E2E_PR         optional PR number for the acceptance identity.
 *   COSPACE_E2E_SHA        optional full commit SHA (default: current HEAD).
 *   COSPACE_E2E_RUN        optional run ID for repeatable cleanup.
 *
 * The script never touches the user's real profile: HOME, user-data-dir and the
 * extension's storage all live under one private acceptance directory.
 */
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  E2E_SCENARIOS,
  buildScenarioReport,
  scenarioLabel,
  selectScenarios,
  type E2EAssertion,
  type E2EScenario,
} from './lib/companion-e2e-report.mts';
import { evaluatePage as tabText, openTab, record } from './lib/cdp-page.mts';

import { clientConfig, desktopLock, preflight, synthetic } from './lib/acceptance-client.mts';

const requested = process.argv[2] === '--client' ? process.argv[3] : undefined;
const session =
  (requested === 'codex' || requested === 'workbuddy') && process.argv.length === 4
    ? preflight(requested)
    : undefined;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const chromePath = process.env.COSPACE_E2E_CHROME;
const companion = path.resolve(
  process.env.COSPACE_E2E_COMPANION ??
    path.join(root, 'apps/cospace-companion/target/debug/cospace-companion'),
);
const extension = await realpath(
  process.env.COSPACE_E2E_EXTENSION ?? path.join(root, 'apps/browser-extension/dist/unpacked'),
).catch((error) => {
  if (session) session.blocked('extension_missing');
  throw error;
});
const hostName = 'com.cospace.review_bridge';

let selected: E2EScenario[];
try {
  selected = session ? [] : selectScenarios(process.argv.slice(2));
} catch (error) {
  console.error(`e2e: ${error instanceof Error ? error.message : String(error)}`);
  console.error(`e2e: scenarios are ${E2E_SCENARIOS.join(', ')}`);
  process.exit(2);
}
const scenarioName = session ? 'client' : scenarioLabel(selected);

const failures: string[] = [];
const log = (message: string) => console.log(`e2e: ${message}`);
const milestones = new Set<string>();
function logOnce(key: string, message: string) {
  if (milestones.has(key)) return;
  milestones.add(key);
  log(message);
}
const emitReport = (value: unknown) => console.log('e2e-report: ' + JSON.stringify(value));

interface Identity {
  pr: number;
  sha: string;
  run: string;
}

function resolveIdentity(): Identity {
  const explicitPr = process.env.COSPACE_E2E_PR?.trim();
  let pr = 0;
  if (explicitPr) {
    if (!/^(?:0|[1-9]\d{0,8})$/u.test(explicitPr)) throw new Error('Invalid COSPACE_E2E_PR');
    pr = Number(explicitPr);
  } else {
    const fromRef = /^refs\/pull\/([1-9]\d*)\//u.exec(process.env.GITHUB_REF ?? '');
    if (fromRef?.[1]) pr = Number(fromRef[1]);
  }
  let sha = process.env.COSPACE_E2E_SHA?.trim() ?? '';
  if (!sha) {
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
    sha = head.status === 0 ? head.stdout.trim() : '';
  }
  if (!/^[a-f0-9]{40}$/u.test(sha)) throw new Error('COSPACE_E2E_SHA must be a full commit SHA');
  const run = process.env.COSPACE_E2E_RUN?.trim() || randomUUID();
  if (!/^[a-zA-Z0-9_-]{1,48}$/u.test(run)) throw new Error('Invalid COSPACE_E2E_RUN');
  return { pr, sha, run };
}

interface AcceptanceResult {
  status: string;
  reason: string;
  directory?: unknown;
  port?: unknown;
  [key: string]: unknown;
}

function acceptance(identity: Identity, action: string): AcceptanceResult {
  const result = spawnSync(
    process.execPath,
    ['scripts/acceptance.mts', action, String(identity.pr), identity.sha, identity.run],
    {
      cwd: root,
      env: {
        ...process.env,
        ...(chromePath ? { COSPACE_E2E_CHROME: chromePath } : {}),
        ...(action === 'start' ? { COSPACE_E2E_EXTENSION: extension } : {}),
      },
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
  const line = result.stdout.trim().split('\n').filter(Boolean).at(-1) ?? '';
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error(`Acceptance ${action} returned no JSON result`);
  }
  const row = record(value);
  if (!row || typeof row.status !== 'string' || typeof row.reason !== 'string')
    throw new Error(`Acceptance ${action} returned an invalid result`);
  return row as AcceptanceResult;
}

class EnvironmentBlocked extends Error {
  readonly reason: string;

  constructor(reason: string) {
    super(`environment blocked: ${reason}`);
    this.reason = reason;
  }
}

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

function extensionId(bytes: Uint8Array): string {
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
  return [...digest].map((hex) => String.fromCharCode(97 + Number.parseInt(hex, 16))).join('');
}

/** Minimal newline-delimited JSON-RPC client for `cospace-companion mcp`. */
class McpClient {
  private readonly child: ChildProcess;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, (value: Record<string, unknown>) => void>();
  private exited: string | undefined;

  constructor(environment: NodeJS.ProcessEnv) {
    this.child = spawn(companion, ['mcp'], { env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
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
  if (!result) throw new Error('MCP call failed');
  return {
    isError: result.isError === true,
    text: result.content?.map((part) => part.text ?? '').join('') ?? '',
    structured: result.structuredContent,
  };
}

async function editorCall(
  tab: ReviewTarget,
  method: string,
  args: Record<string, unknown>,
): Promise<{ status: number; body: unknown }> {
  const request = JSON.stringify({ method, args });
  const result: unknown = JSON.parse(
    await tabText(
      tab,
      `(async () => {
    const response = await fetch('api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: ${JSON.stringify(request)}
    });
    return JSON.stringify({ status: response.status, body: response.ok ? await response.json() : null });
  })()`,
    ),
  );
  if (
    typeof result !== 'object' ||
    result === null ||
    !('status' in result) ||
    typeof result.status !== 'number' ||
    !('body' in result)
  )
    throw new Error('Invalid editor response');
  return { status: result.status, body: result.body };
}

function editorResult(response: { status: number; body: unknown }): unknown {
  if (
    response.status !== 200 ||
    typeof response.body !== 'object' ||
    response.body === null ||
    !('result' in response.body)
  )
    throw new Error('Document editor API call failed');
  return response.body.result;
}

interface ReviewTarget {
  debuggerUrl: string;
  frame?: URL;
}

const manifestSource = path.join(extension, 'manifest.json');
const manifest = record(JSON.parse(await readFile(manifestSource, 'utf8')) as unknown);
if (!manifest || (manifest.key !== undefined && typeof manifest.key !== 'string'))
  throw new Error('The unpacked manifest is invalid');
const id = extensionId(
  typeof manifest.key === 'string' ? Buffer.from(manifest.key, 'base64') : Buffer.from(extension),
);

interface PreparedEnvironment {
  directory: string;
  environment: NodeJS.ProcessEnv;
  socket: string;
}

function runtimeEnvironment(directory: string): NodeJS.ProcessEnv {
  const home = path.join(directory, 'home');
  const configHome = path.join(home, '.config');
  return {
    ...process.env,
    HOME: home,
    CHROME_CONFIG_HOME: configHome,
    XDG_CONFIG_HOME: configHome,
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    TMPDIR: path.join(directory, 'tmp'),
    COSPACE_BROWSER_PROFILE: 'run',
  };
}

let identity: Identity;
let environment: PreparedEnvironment | undefined;
let browserRunning = false;
let port: number | undefined;
let mcp: McpClient | undefined;
let mcpVersion: string | undefined;
const sidebarServers: ReturnType<typeof createHttpServer>[] = [];
const assertions: E2EAssertion[] = [];

function requireEnvironment(): PreparedEnvironment {
  if (!environment) throw new Error('The acceptance environment is not prepared');
  return environment;
}

function requirePort(): number {
  if (!port) throw new Error('The browser is not running');
  return port;
}

async function step<T>(name: string, body: () => Promise<T> | T): Promise<T> {
  try {
    const value = await body();
    assertions.push({ name, status: 'passed' });
    return value;
  } catch (error) {
    assertions.push({ name, status: 'failed' });
    throw error;
  }
}

async function registerHost(prepared: PreparedEnvironment) {
  const home = path.join(prepared.directory, 'home');
  const chromeConfig =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support', 'Google', 'Chrome')
      : path.join(home, '.config', 'google-chrome');
  await mkdir(chromeConfig, { recursive: true });
  const install = spawnSync(
    companion,
    ['install-host', '--browser', 'chrome', '--extension-id', id],
    { env: prepared.environment, encoding: 'utf8' },
  );
  if (install.status !== 0) throw new Error('install-host failed');
  const installed = path.join(chromeConfig, 'NativeMessagingHosts', `${hostName}.json`);
  const target = path.join(
    prepared.directory,
    'profile',
    'NativeMessagingHosts',
    `${hostName}.json`,
  );
  await mkdir(path.dirname(target), { recursive: true });
  await cp(installed, target);
}

async function startBrowser() {
  if (browserRunning) return;
  const started = acceptance(identity, 'start');
  if (started.status !== 'passed') {
    if (started.status === 'blocked' || started.status === 'not_applicable')
      throw new EnvironmentBlocked(started.reason);
    throw new Error(`The browser did not start: ${started.reason}`);
  }
  if (typeof started.port !== 'number') throw new Error('Acceptance start returned no port');
  port = started.port;
  browserRunning = true;
  const prepared = requireEnvironment();
  await waitFor('the bridge socket', 30_000, async () =>
    (await exists(prepared.socket)) ? true : undefined,
  );
  logOnce('browser', 'browser is up and the host registered');
}

async function stopBrowser() {
  if (!browserRunning) return;
  const stopped = acceptance(identity, 'stop');
  if (stopped.status !== 'passed') throw new Error(`The browser did not stop: ${stopped.reason}`);
  browserRunning = false;
  port = undefined;
  const prepared = requireEnvironment();
  await waitFor('the host to exit', 15_000, async () =>
    (await exists(prepared.socket)) ? undefined : true,
  );
}

async function ensureMcp(): Promise<McpClient> {
  if (mcp) return mcp;
  const prepared = requireEnvironment();
  const client = new McpClient(prepared.environment);
  mcp = client;
  const init = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'cospace-e2e', version: '0' },
  });
  if (!(init.result as { capabilities?: unknown } | undefined)?.capabilities)
    throw new Error('initialize returned no capabilities');
  const serverInfo = record(record(init.result)?.serverInfo);
  if (typeof serverInfo?.version !== 'string') throw new Error('initialize returned no version');
  mcpVersion = serverInfo.version;
  await client.notify('notifications/initialized');
  logOnce('mcp', 'MCP initialized');
  const expectedTools = [
    'space_comment_list',
    'space_document_create',
    'space_document_find',
    'space_document_read',
    'space_folder_list',
    'space_suggest',
    'space_suggest_batch',
    'space_suggestion_list',
  ];
  const catalog = record((await client.request('tools/list')).result);
  const tools = Array.isArray(catalog?.tools)
    ? catalog.tools.map((tool: unknown) => record(tool)?.name).sort()
    : [];
  if (JSON.stringify(tools) !== JSON.stringify(expectedTools))
    throw new Error('MCP tool catalog changed');
  return client;
}

function doctorRuntime(environment: NodeJS.ProcessEnv): {
  report: Record<string, unknown>;
  runtime: Record<string, unknown>;
} {
  const result = spawnSync(companion, ['doctor', '--json'], {
    env: environment,
    encoding: 'utf8',
    timeout: 20_000,
  });
  if (result.error || result.status === null) throw new Error('doctor did not return a report');
  let report: Record<string, unknown> | null;
  try {
    report = record(JSON.parse(result.stdout));
  } catch {
    throw new Error('doctor returned invalid JSON');
  }
  const runtime = record(report?.runtime);
  if (!report || !runtime) throw new Error('doctor report is missing runtime state');
  return { report, runtime };
}

function requireMcp(): McpClient {
  if (!mcp) throw new Error('MCP is not initialized');
  return mcp;
}

function reviewUrl(result: CallResult): URL {
  if (
    result.isError ||
    typeof result.structured !== 'object' ||
    result.structured === null ||
    !('reviewUrl' in result.structured) ||
    typeof result.structured.reviewUrl !== 'string'
  )
    throw new Error('Successful document tool did not return reviewUrl');
  const url = new URL(result.structured.reviewUrl);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port)
    throw new Error('reviewUrl did not point to the local Native Messaging Host');
  return url;
}

interface DocumentTarget {
  id: string;
  marker: string;
  content: string;
  preview: URL;
}

async function createDocument(scenario: E2EScenario): Promise<DocumentTarget> {
  const client = await ensureMcp();
  const marker = `E2E ${scenario} ${randomUUID().slice(0, 8)}`;
  const content = `# ${marker}\n\nhello from the end-to-end check`;
  const created = callResult(
    await client.request('tools/call', {
      name: 'space_document_create',
      arguments: { text: content },
    }),
  );
  if (created.isError) throw new Error('create failed');
  reviewUrl(created);
  const parsed = record(JSON.parse(created.text));
  if (typeof parsed?.id !== 'string') throw new Error('create returned no document id');
  const read = callResult(
    await client.request('tools/call', {
      name: 'space_document_read',
      arguments: { id: parsed.id },
    }),
  );
  if (read.isError || !read.text.includes('hello from the end-to-end check'))
    throw new Error('read did not return the document');
  const preview = reviewUrl(read);
  logOnce('readback', 'read the document back through the bridge');
  return { id: parsed.id, marker, content, preview };
}

async function openStandalone(doc: DocumentTarget): Promise<ReviewTarget> {
  const target = { debuggerUrl: await openTab(requirePort(), doc.preview.href) };
  await waitFor('standalone review to render', 15_000, async () =>
    (await tabText(target)).includes('hello from the end-to-end check') ? true : undefined,
  );
  return target;
}

async function openExtensionReview(doc: DocumentTarget): Promise<ReviewTarget> {
  const address = `chrome-extension://${id}/review.html?id=${encodeURIComponent(doc.id)}`;
  const target = { debuggerUrl: await openTab(requirePort(), address) };
  await waitFor('extension review page to render', 12_000, async () =>
    (await tabText(target)).includes('hello from the end-to-end check') ? true : undefined,
  );
  return target;
}

async function openSidebar(doc: DocumentTarget) {
  const server = createHttpServer((_, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(
      `<!doctype html><iframe width="1100" height="800" src="${doc.preview.href}"></iframe>`,
    );
  });
  sidebarServers.push(server);
  const sidebarPort = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') resolve(address.port);
      else reject(new Error('Could not open the URL-only sidebar test server'));
    });
  });
  const target = {
    debuggerUrl: await openTab(requirePort(), `http://127.0.0.1:${sidebarPort}/`),
    frame: doc.preview,
  };
  await waitFor('URL-only sidebar to render the full editor', 15_000, async () =>
    (await tabText(
      target,
      "document.querySelector('.space-tools-menu-trigger') ? 'ready' : ''",
    )) === 'ready'
      ? true
      : undefined,
  );
  return { server, port: sidebarPort, target };
}

async function runMcpScenario() {
  const doc = await step('mcp.create_document', () => createDocument('mcp'));
  await step('mcp.preview_guard', async () => {
    const preview = doc.preview;
    const publicResponse = await fetch(new URL('../invalid/document', preview));
    if (publicResponse.status !== 404) throw new Error('Unknown document route was accepted');
    const otherDocument = await fetch(new URL('document/another-document', preview));
    if (otherDocument.status !== 404) throw new Error('Preview accepted a cross-document route');
    const mutation = await fetch(new URL('document', preview), { method: 'POST' });
    if (mutation.ok) throw new Error('Preview endpoint accepted a write');
  });
  await step('mcp.standalone_render', () => openStandalone(doc));
}

async function runPopupScenario() {
  const doc = await step('popup.create_document', () => createDocument('popup'));
  const popup = await step('popup.open', async () => ({
    debuggerUrl: await openTab(requirePort(), `chrome-extension://${id}/popup.html`),
  }));
  await step('popup.list_document', () =>
    waitFor('document in the extension popup', 10_000, async () =>
      (await tabText(
        popup,
        `[...document.querySelectorAll('.document-row')].some((row) => row.textContent.includes(${JSON.stringify(doc.marker)})) ? 'ready' : ''`,
      )) === 'ready'
        ? true
        : undefined,
    ),
  );
  await step('popup.doctor', () => {
    if (typeof mcpVersion !== 'string') throw new Error('MCP version is unknown');
    const environment = requireEnvironment().environment;
    const { report, runtime } = doctorRuntime(environment);
    if (
      report.version !== mcpVersion ||
      runtime.companionVersion !== mcpVersion ||
      runtime.state !== 'connected' ||
      runtime.connected !== true ||
      runtime.extensionConnected !== true ||
      runtime.errorCode != null ||
      typeof runtime.updateState !== 'string'
    )
      throw new Error('doctor did not report the live host, extension and update state');
    const text = spawnSync(companion, ['doctor'], {
      env: environment,
      encoding: 'utf8',
      timeout: 20_000,
    });
    if (
      text.error ||
      typeof text.stdout !== 'string' ||
      !text.stdout.includes(
        `Bridge: answering as ${mcpVersion}, protocol ${String(runtime.protocolVersion)}, update`,
      ) ||
      !text.stdout.includes('Extension: connected')
    )
      throw new Error('doctor text output did not report the live host and extension');
  });
  await step('popup.bridge_version', () =>
    waitFor('popup to show the host version', 10_000, async () => {
      if (typeof mcpVersion !== 'string') return undefined;
      const title = String(
        await tabText(popup, "document.querySelector('.status-pill')?.getAttribute('title') ?? ''"),
      );
      return title.includes(mcpVersion) ? true : undefined;
    }),
  );
  await step('popup.click_document', async () => {
    const clicked = await tabText(
      popup,
      `(() => {
        const row = [...document.querySelectorAll('.document-row')]
          .find((item) => item.textContent.includes(${JSON.stringify(doc.marker)}));
        row?.click();
        return row ? 'clicked' : '';
      })()`,
    );
    if (clicked !== 'clicked') throw new Error('The popup did not list the created document');
  });
  const extensionReview = await step('popup.open_review', () =>
    waitFor('popup to open the extension review page', 10_000, async () => {
      const response = await fetch(`http://127.0.0.1:${requirePort()}/json/list`);
      const tabs: unknown = await response.json();
      if (!Array.isArray(tabs)) return undefined;
      const address = `chrome-extension://${id}/review.html?id=${encodeURIComponent(doc.id)}`;
      const tab = tabs.map((item: unknown) => record(item)).find((item) => item?.url === address);
      return typeof tab?.webSocketDebuggerUrl === 'string'
        ? { debuggerUrl: tab.webSocketDebuggerUrl }
        : undefined;
    }),
  );
  await step('popup.render_review', () =>
    waitFor('extension review page to render', 12_000, async () =>
      (await tabText(extensionReview)).includes('hello from the end-to-end check')
        ? true
        : undefined,
    ),
  );
  logOnce('popup', 'popup recent document opened the extension review page');
}

async function runSidebarScenario() {
  const doc = await step('sidebar.create_document', () => createDocument('sidebar'));
  const standalone = await step('sidebar.standalone_render', () => openStandalone(doc));
  const extensionReview = await step('sidebar.extension_review', () => openExtensionReview(doc));
  const sidebar = await step('sidebar.open_editor', () => openSidebar(doc));
  const editor = sidebar.target;
  const editorSnapshot = await step('sidebar.scope', async () => {
    const snapshot = editorResult(await editorCall(editor, 'readDocument', { docId: doc.id }));
    if (
      typeof snapshot !== 'object' ||
      snapshot === null ||
      !('version' in snapshot) ||
      typeof snapshot.version !== 'number'
    )
      throw new Error('Editor did not load a versioned document');
    for (const [method, args] of [
      ['readDocument', { docId: 'another-document' }],
      ['getDocumentSummaries', { docId: doc.id }],
      ['saveInstructions', { docId: doc.id, scope: 'global' }],
    ] as const) {
      if ((await editorCall(editor, method, args)).status !== 403)
        throw new Error('Editor permitted access outside its document scope');
    }
    return snapshot;
  });
  await step('sidebar.edit_sync', async () => {
    editorResult(
      await editorCall(editor, 'updateDocument', {
        docId: doc.id,
        baseVersion: editorSnapshot.version,
        content: doc.content + ' and the editor',
        operationId: randomUUID(),
      }),
    );
    await waitFor('sidebar edit to sync to the standalone review page', 10_000, async () =>
      (await tabText(standalone)).includes('and the editor') ? true : undefined,
    );
    if ((await tabText(extensionReview, 'document.visibilityState')) !== 'hidden')
      throw new Error('Extension review tab must be hidden to exercise background sync');
    await waitFor('sidebar edit to sync to the hidden extension review page', 10_000, async () =>
      (await tabText(extensionReview)).includes('and the editor') ? true : undefined,
    );
    const extensionWrite = await tabText(
      extensionReview,
      `(async () => {
      const docId = ${JSON.stringify(doc.id)};
      const { result: snapshot } = await chrome.runtime.sendMessage({
        type: 'review-api', method: 'readDocument', args: { docId },
      });
      const result = await chrome.runtime.sendMessage({
        type: 'review-api', method: 'updateDocument',
        args: { docId, baseVersion: snapshot.version,
          content: snapshot.content + ' and the extension', operationId: crypto.randomUUID() },
      });
      return result.ok === true ? 'saved' : 'failed';
    })()`,
    );
    if (extensionWrite !== 'saved')
      throw new Error('Could not edit from the extension review page');
    await waitFor('extension edit to sync to the Agent side panel', 10_000, async () =>
      (await tabText(editor)).includes('and the extension') ? true : undefined,
    );
  });
  logOnce('sidebar', 'extension and Agent side panel synchronized edits in both directions');
  await step('sidebar.preferences', async () => {
    editorResult(
      await editorCall(editor, 'saveInstructions', {
        docId: doc.id,
        scope: 'document',
        content: 'Document preview test',
        baseVersion: 0,
        operationId: randomUUID(),
      }),
    );
    if (
      !JSON.stringify(
        editorResult(await editorCall(editor, 'readCollaboration', { docId: doc.id })),
      ).includes('Document preview test')
    )
      throw new Error('Document preferences did not persist');
    const foreignWrite = await fetch(new URL('api', doc.preview), {
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${sidebar.port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ method: 'updateDocument', args: { docId: doc.id } }),
    });
    if (foreignWrite.ok) throw new Error('Host accepted a cross-origin browser write');
  });
  await step('sidebar.reload_and_export', async () => {
    await tabText(editor, "setTimeout(() => location.reload(), 0); 'reloading'");
    await waitFor('session-free editor after refresh', 10_000, async () =>
      (await editorCall(editor, 'readDocument', { docId: doc.id })).status === 200
        ? true
        : undefined,
    );
    await waitFor('editor toolbar after refresh', 10_000, async () =>
      (await tabText(
        editor,
        "document.querySelector('.space-tools-menu-trigger') ? 'ready' : ''",
      )) === 'ready'
        ? true
        : undefined,
    );
    for (const extensionName of ['.md', '.docx']) {
      const download = await tabText(
        standalone,
        `new Promise((resolve) => {
        const click = HTMLAnchorElement.prototype.click;
        const create = URL.createObjectURL;
        let generated = null;
        const restore = () => {
          HTMLAnchorElement.prototype.click = click;
          URL.createObjectURL = create;
        };
        const timer = setTimeout(() => {
          restore();
          resolve('');
        }, 1500);
        URL.createObjectURL = function (blob) {
          const address = create.call(URL, blob);
          generated = { address, size: blob.size };
          return address;
        };
        HTMLAnchorElement.prototype.click = function () {
          clearTimeout(timer);
          restore();
          resolve(generated?.address === this.href && generated.size > 0 &&
            this.download.endsWith(${JSON.stringify(extensionName)}) ? 'download' : '');
        };
        document.querySelector('.space-tools-menu-trigger')?.click();
        setTimeout(() => {
          const button = [...document.querySelectorAll('.space-tools-menu-panel button')]
            .find((item) => item.textContent.includes(${JSON.stringify(extensionName)}));
          button?.click();
        }, 0);
      })`,
      );
      if (download !== 'download')
        throw new Error(`Editor export did not produce a ${extensionName} document`);
    }
  });
  logOnce(
    'reload',
    'URL-only side panel edited the document without a session and recovered on reload',
  );
  await step('sidebar.version_conflict', async () => {
    const snapshot = (await (await fetch(new URL('document', doc.preview))).json()) as {
      version?: unknown;
      content?: unknown;
    };
    if (typeof snapshot.version !== 'number' || typeof snapshot.content !== 'string')
      throw new Error('Preview snapshot did not return versioned document content');
    const staleWrite = await editorCall(editor, 'updateDocument', {
      docId: doc.id,
      baseVersion: snapshot.version - 1,
      content: 'Stale edit',
      operationId: randomUUID(),
    });
    if (!JSON.stringify(staleWrite.body).includes('VERSION_CONFLICT'))
      throw new Error('Editor did not preserve the kernel version conflict');
  });
  await step('sidebar.comments', async () => {
    const snapshot = (await (await fetch(new URL('document', doc.preview))).json()) as {
      version?: unknown;
      content?: unknown;
    };
    if (typeof snapshot.version !== 'number' || typeof snapshot.content !== 'string')
      throw new Error('Preview snapshot did not return versioned document content');
    const commentText = 'Created through the document editor';
    const from = snapshot.content.indexOf('hello');
    if (from < 0) throw new Error('Preview snapshot did not contain the test text');
    editorResult(
      await editorCall(editor, 'createComment', {
        docId: doc.id,
        quote: 'hello',
        body: commentText,
        anchor: { from, to: from + 5, version: snapshot.version },
        operationId: randomUUID(),
      }),
    );
    await waitFor('editor comment to sync to the preview', 10_000, async () =>
      (await tabText(standalone)).includes(commentText) ? true : undefined,
    );
    const comments = editorResult(await editorCall(editor, 'listComments', { docId: doc.id }));
    const comment = Array.isArray(comments)
      ? comments.find(
          (item: unknown) =>
            typeof item === 'object' &&
            item !== null &&
            'body' in item &&
            item.body === commentText,
        )
      : null;
    if (typeof comment?.id !== 'string')
      throw new Error('Comment was not returned by the editor API');
    editorResult(
      await editorCall(editor, 'deleteComment', {
        docId: doc.id,
        commentId: comment.id,
        operationId: randomUUID(),
      }),
    );
    await waitFor('deleted comment to leave the preview', 10_000, async () =>
      (await tabText(standalone)).includes(commentText) ? undefined : true,
    );
  });
}

async function runSuggestionsScenario() {
  const doc = await step('suggestions.create_document', () => createDocument('suggestions'));
  const standalone = await step('suggestions.standalone_render', () => openStandalone(doc));
  const sidebar = await step('suggestions.open_editor', () => openSidebar(doc));
  const editor = sidebar.target;
  await step('suggestions.comments', async () => {
    const snapshot = (await (await fetch(new URL('document', doc.preview))).json()) as {
      version?: unknown;
      content?: unknown;
    };
    if (typeof snapshot.version !== 'number' || typeof snapshot.content !== 'string')
      throw new Error('Preview snapshot did not return versioned document content');
    const commentText = 'Created through the document editor';
    const from = snapshot.content.indexOf('hello');
    if (from < 0) throw new Error('Preview snapshot did not contain the test text');
    editorResult(
      await editorCall(editor, 'createComment', {
        docId: doc.id,
        quote: 'hello',
        body: commentText,
        anchor: { from, to: from + 5, version: snapshot.version },
        operationId: randomUUID(),
      }),
    );
    await waitFor('editor comment to sync to the preview', 10_000, async () =>
      (await tabText(standalone)).includes(commentText) ? true : undefined,
    );
    const comments = editorResult(await editorCall(editor, 'listComments', { docId: doc.id }));
    const comment = Array.isArray(comments)
      ? comments.find(
          (item: unknown) =>
            typeof item === 'object' &&
            item !== null &&
            'body' in item &&
            item.body === commentText,
        )
      : null;
    if (typeof comment?.id !== 'string')
      throw new Error('Comment was not returned by the editor API');
    editorResult(
      await editorCall(editor, 'deleteComment', {
        docId: doc.id,
        commentId: comment.id,
        operationId: randomUUID(),
      }),
    );
    await waitFor('deleted comment to leave the preview', 10_000, async () =>
      (await tabText(standalone)).includes(commentText) ? undefined : true,
    );
  });
  const snapshot = await step('suggestions.preview_snapshot', async () => {
    const value = (await (await fetch(new URL('document', doc.preview))).json()) as {
      version?: unknown;
      content?: unknown;
    };
    if (typeof value.version !== 'number' || typeof value.content !== 'string')
      throw new Error('Preview snapshot did not return versioned document content');
    if (!value.content.includes('hello'))
      throw new Error('Preview snapshot did not contain the test text');
    return value as { version: number; content: string };
  });
  const from = snapshot.content.indexOf('hello');
  const client = requireMcp();
  await step('suggestions.accept', async () => {
    const suggested = callResult(
      await client.request('tools/call', {
        name: 'space_suggest',
        arguments: {
          docId: doc.id,
          baseVersion: snapshot.version,
          from,
          to: from + 5,
          expected: 'hello',
          replacement: 'greetings',
          explanation: 'Live preview test suggestion',
        },
      }),
    );
    reviewUrl(suggested);
    const updated = await (await fetch(new URL('document', doc.preview))).text();
    if (!updated.includes('Live preview test suggestion'))
      throw new Error('Updated preview snapshot did not include the committed suggestion');
    await waitFor('open preview to update after the suggestion', 15_000, async () => {
      const text = await tabText(standalone);
      return text.includes('Live preview test suggestion') && text.includes('greetings')
        ? true
        : undefined;
    });
    const batch = callResult(
      await client.request('tools/call', {
        name: 'space_suggest_batch',
        arguments: {
          docId: doc.id,
          baseVersion: snapshot.version,
          suggestions: [
            {
              from: from + 6,
              to: from + 10,
              expected: 'from',
              replacement: 'via',
              explanation: 'Batch rejection test suggestion',
            },
          ],
        },
      }),
    );
    reviewUrl(batch);
    const listed = callResult(
      await client.request('tools/call', {
        name: 'space_suggestion_list',
        arguments: { docId: doc.id },
      }),
    );
    if (listed.isError || listed.text.includes('"reviewUrl"'))
      throw new Error('Suggestion listing unexpectedly returned a preview link');
    await waitFor('editor to receive the agent suggestion', 10_000, async () =>
      (await tabText(editor)).includes('Live preview test suggestion') ? true : undefined,
    );
    const accepted = await tabText(
      editor,
      `(() => {
      const card = [...document.querySelectorAll('[data-suggestion-card]')]
        .find((item) => item.textContent.includes('Live preview test suggestion'));
      const button = card?.querySelector('button.is-accept');
      button?.click();
      return button ? 'clicked' : '';
    })()`,
    );
    if (accepted !== 'clicked')
      throw new Error('The embedded review did not expose the accept action');
    await waitFor('accepted suggestion to sync', 10_000, async () => {
      const result = await (await fetch(new URL('document', doc.preview))).text();
      return result.includes('greetings from') && !result.includes('Live preview test suggestion')
        ? true
        : undefined;
    });
    await waitFor('embedded review to show the batch suggestion', 10_000, async () =>
      (await tabText(editor)).includes('Batch rejection test suggestion') ? true : undefined,
    );
    const rejected = await tabText(
      editor,
      `(() => {
      const card = [...document.querySelectorAll('[data-suggestion-card]')]
        .find((item) => item.textContent.includes('Batch rejection test suggestion'));
      const button = card?.querySelector('button.is-reject');
      button?.click();
      return button ? 'clicked' : '';
    })()`,
    );
    if (rejected !== 'clicked')
      throw new Error('The embedded review did not expose the reject action');
    await waitFor('rejected suggestion to sync', 10_000, async () => {
      const result = await (await fetch(new URL('document', doc.preview))).text();
      return result.includes('greetings from') &&
        !result.includes('Batch rejection test suggestion')
        ? true
        : undefined;
    });
  });
  logOnce(
    'suggestions',
    'standalone and embedded review pages synchronized with MCP suggestions and decisions',
  );
}

async function runOfflineScenario() {
  const doc = await step('offline.create_document', () => createDocument('offline'));
  await step('offline.stop', () => stopBrowser());
  await step('offline.doctor_host_offline', async () => {
    const { runtime } = doctorRuntime(requireEnvironment().environment);
    if (runtime.state !== 'host-offline' || runtime.connected !== false)
      throw new Error('doctor did not report the missing host');
  });
  await step('offline.preview_closed', async () => {
    const closed = await fetch(doc.preview, { signal: AbortSignal.timeout(2000) }).then(
      () => false,
      () => true,
    );
    if (!closed) throw new Error('Preview port stayed open after browser shutdown');
  });
  const client = requireMcp();
  await step('offline.extension_offline', async () => {
    const offline = callResult(
      await client.request('tools/call', {
        name: 'space_document_read',
        arguments: { id: doc.id },
      }),
    );
    if (!offline.isError || !offline.text.includes('EXTENSION_OFFLINE'))
      throw new Error('offline call did not report EXTENSION_OFFLINE');
  });
  logOnce('offline', 'offline call reported EXTENSION_OFFLINE');
  await step('offline.reconnect', async () => {
    await startBrowser();
    const reconnected = await waitFor('reconnected MCP call', 10_000, async () => {
      const result = callResult(
        await client.request('tools/call', {
          name: 'space_document_read',
          arguments: { id: doc.id },
        }),
      );
      return !result.isError && result.text.includes('hello from the end-to-end check')
        ? result
        : undefined;
    });
    reviewUrl(reconnected);
  });
  await step('offline.doctor_reconnected', async () => {
    const { runtime } = doctorRuntime(requireEnvironment().environment);
    if (
      runtime.state !== 'connected' ||
      runtime.connected !== true ||
      runtime.extensionConnected !== true
    )
      throw new Error('doctor did not recover after the bridge reconnected');
  });
  logOnce('reconnect', 'reconnected and issued a fresh preview link');
}

const scenarios: Record<E2EScenario, () => Promise<void>> = {
  mcp: runMcpScenario,
  popup: runPopupScenario,
  sidebar: runSidebarScenario,
  suggestions: runSuggestionsScenario,
  offline: runOfflineScenario,
};

async function main(): Promise<number> {
  identity = resolveIdentity();
  const preparedResult = acceptance(identity, 'prepare');
  if (preparedResult.status !== 'passed') {
    emitReport(preparedResult);
    return preparedResult.status === 'blocked' || preparedResult.status === 'not_applicable'
      ? 2
      : 1;
  }
  const directory = preparedResult.directory;
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) {
    emitReport(preparedResult);
    return 2;
  }
  environment = {
    directory,
    environment: runtimeEnvironment(directory),
    socket: path.join(directory, 'home', '.cospace-browser-bridge', 'run', 'bridge.sock'),
  };
  let status: 'passed' | 'failed' | 'blocked' = 'passed';
  let reason = 'assertions_passed';
  try {
    await step('environment.register_host', () => registerHost(requireEnvironment()));
    await startBrowser();
    await step('environment.initialize_mcp', () => ensureMcp());
    for (const scenario of selected) await scenarios[scenario]();
  } catch (error) {
    failures.push(error instanceof Error ? error.message : String(error));
    if (error instanceof EnvironmentBlocked) {
      status = 'blocked';
      reason = error.reason;
    } else {
      status = 'failed';
      reason = 'assertion_failed';
      if (!assertions.some((assertion) => assertion.status === 'failed'))
        assertions.push({ name: 'environment.setup', status: 'failed' });
    }
    console.error(`e2e failed: ${failures[0]}`);
  }
  let exitCode = status === 'passed' ? 0 : status === 'blocked' ? 2 : 1;
  try {
    const scenarioReport = buildScenarioReport(scenarioName, status, reason, assertions);
    await writeFile(path.join(directory, 'scenario.json'), JSON.stringify(scenarioReport) + '\n', {
      mode: 0o600,
    });
    const reported = acceptance(identity, 'report');
    emitReport(reported);
    if (status === 'passed') {
      if (reported.status !== 'passed') exitCode = 1;
      else logOnce('all', 'all assertions passed');
    }
  } finally {
    for (const server of sidebarServers) {
      server.closeAllConnections();
      server.close();
    }
    mcp?.close();
    mcp = undefined;
    const cleaned = acceptance(identity, 'cleanup');
    if (cleaned.status !== 'passed') {
      console.error(`e2e: cleanup ${cleaned.status} ${cleaned.reason}`);
      console.error(
        `e2e: rerun cleanup for acceptance ${identity.pr} ${identity.sha} ${identity.run}`,
      );
      exitCode = 3;
    }
  }
  return exitCode;
}

// Keep the interactive terminal descriptors, but give the client and its
// stdio relay their own process group. Never signal the supervisor's group.
async function launchClient(
  executable: string,
  args: string[],
  options: SpawnOptions,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const child = spawn(executable, args, { ...options, detached: true });
  const group = child.pid;
  if (!group) return new Promise<never>((_, reject) => child.once('error', reject));
  const killGroup = (name: NodeJS.Signals) => {
    try {
      process.kill(-group, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(name);
    }
  };
  let escalation: NodeJS.Timeout | undefined;
  const stop = () => {
    if (escalation) return;
    killGroup('SIGTERM');
    escalation = setTimeout(() => killGroup('SIGKILL'), 1000);
  };
  const deadline = setTimeout(stop, 600000);
  signal.addEventListener('abort', stop, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    return code === 0 && !escalation;
  } finally {
    clearTimeout(deadline);
    clearTimeout(escalation);
    signal.removeEventListener('abort', stop);
    // Even a cooperative client may leave helpers behind.
    killGroup('SIGKILL');
  }
}

async function superviseClient(active: ReturnType<typeof preflight>) {
  const controller = new AbortController();
  const interrupt = () => controller.abort(130);
  const terminate = () => controller.abort(143);
  const hangup = () => controller.abort(129);
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  process.on('SIGHUP', hangup);
  try {
    return await runClient(active, controller.signal);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
    process.off('SIGHUP', hangup);
  }
}

// Supervised mode has its own evidence; it never starts the standard MCP client.
async function runClient(active: ReturnType<typeof preflight>, signal: AbortSignal) {
  identity = resolveIdentity();
  identity.run = randomUUID();
  const prepared = acceptance(identity, 'prepare');
  if (prepared.status !== 'passed' || typeof prepared.directory !== 'string')
    return active.blocked('prepare_failed');
  const directory = prepared.directory;
  const home = path.join(directory, 'home');
  const { client } = active.base;
  const checks: string[] = [];
  let unlock: (() => void) | undefined;
  let status = 'blocked';
  let reason = 'desktop_busy';
  let cleanup = false;
  try {
    unlock = desktopLock(path.dirname(directory));
    environment = {
      directory,
      environment: runtimeEnvironment(directory),
      socket: path.join(home, '.cospace-browser-bridge/run/bridge.sock'),
    };
    reason = 'companion_unavailable';
    await registerHost(environment);
    checks.push('installed');
    signal.throwIfAborted();
    reason = 'browser_unavailable';
    await startBrowser();
    signal.throwIfAborted();
    reason = 'config_unavailable';
    clientConfig(client, home, companion, synthetic);
    for (const retry of [false, true]) {
      signal.throwIfAborted();
      if (retry) {
        await stopBrowser();
        signal.throwIfAborted();
        await startBrowser();
        await writeFile(path.join(home, 'restart'), '1', { mode: 0o600, flag: 'wx' });
      }
      reason = 'client_or_login_required';
      const launched = await launchClient(
        active.executable,
        client === 'codex' ? [] : ['--user-data-dir=' + path.join(home, 'workbuddy-profile')],
        {
          cwd: home,
          env: {
            HOME: home,
            CODEX_HOME: path.join(home, '.codex'),
            TMPDIR: path.join(directory, 'tmp'),
            PATH: '/usr/bin:/bin',
            TERM: 'xterm-256color',
          },
          stdio: client === 'codex' ? 'inherit' : 'ignore',
        },
        signal,
      );
      signal.throwIfAborted();
      if (!launched) throw new Error('client_unavailable');
      const prefix = retry ? 'restart-' : '';
      for (const event of retry
        ? ['configured', 'discovered', 'recovered']
        : ['configured', 'discovered', 'created', 'read']) {
        if (!(await exists(path.join(home, prefix + event)))) throw new Error('incomplete_session');
        checks.push(prefix + event);
        reason = 'missing_client_evidence';
      }
      const docId = await readFile(path.join(home, 'created'), 'utf8');
      status = 'failed';
      reason = 'extension_mismatch';
      if (!/^[\w-]{1,128}$/.test(docId)) throw new Error('invalid_id');
      const target = {
        debuggerUrl: await openTab(
          requirePort(),
          'chrome-extension://' + id + '/review.html?id=' + encodeURIComponent(docId),
        ),
      };
      await waitFor('extension readback', 12000, async () => {
        const value = await tabText(
          target,
          `(async () => {
          const docId=${JSON.stringify(docId)};
          const {result}=await chrome.runtime.sendMessage({type:'review-api',method:'readDocument',args:{docId}});
          return result?.id===docId&&result.content===${JSON.stringify(synthetic)}?'verified':'missing';
        })()`,
        );
        return value === 'verified' ? true : undefined;
      });
      checks.push(prefix + 'extension');
      status = 'blocked';
      reason = 'restart_unavailable';
    }
    status = 'passed';
    reason = 'verified';
  } catch {
    // Only fixed stage codes enter evidence.
  } finally {
    try {
      cleanup = acceptance(identity, 'cleanup').status === 'passed';
    } catch {
      cleanup = false;
    } finally {
      unlock?.();
    }
  }
  if (signal.aborted) {
    status = 'blocked';
    reason = 'interrupted';
  }
  if (!cleanup) {
    status = 'failed';
    reason = 'cleanup_failed';
  }
  console.log(JSON.stringify({ ...identity, ...active.base, status, reason, checks, cleanup }));
  if (cleanup && signal.aborted) return Number(signal.reason);
  return !cleanup ? 3 : status === 'passed' ? 0 : status === 'blocked' ? 2 : 1;
}

process.exitCode = session ? await superviseClient(session) : await main();
