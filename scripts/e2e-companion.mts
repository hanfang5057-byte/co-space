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
import { createServer as createHttpServer } from 'node:http';
import { createHash } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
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
const extension = await realpath(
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

function extensionId(bytes: Uint8Array): string {
  const digest = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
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

  constructor() {
    this.child = spawn(companion, ['mcp'], {
      env: childEnv,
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
const configHome = path.join(home, '.config');
const chromeConfig = path.join(configHome, 'google-chrome');
const childEnv = {
  ...process.env,
  HOME: home,
  CHROME_CONFIG_HOME: configHome,
  XDG_CONFIG_HOME: configHome,
  XDG_CACHE_HOME: path.join(home, '.cache'),
  XDG_DATA_HOME: path.join(home, '.local', 'share'),
  COSPACE_BROWSER_PROFILE: profile,
};
const chromeLog = path.join(home, 'chrome.log');
const userData = path.join(home, 'chrome-profile');
const socket = path.join(home, '.cospace-browser-bridge', profile, 'bridge.sock');
const manifestSource = path.join(extension, 'manifest.json');
const manifest = record(JSON.parse(await readFile(manifestSource, 'utf8')) as unknown);
if (!manifest || (manifest.key !== undefined && typeof manifest.key !== 'string'))
  throw new Error('The unpacked manifest is invalid');
const id = extensionId(
  typeof manifest.key === 'string' ? Buffer.from(manifest.key, 'base64') : Buffer.from(extension),
);

let chrome: ChildProcess | undefined;
let mcp: McpClient | undefined;
let sidebarServer: ReturnType<typeof createHttpServer> | undefined;

async function startBrowser(): Promise<number> {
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
      env: childEnv,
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
  return port;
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

interface ReviewTarget {
  debuggerUrl: string;
  frame?: URL;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

async function tabText(
  target: ReviewTarget,
  expression = 'document.body?.textContent ?? ""',
): Promise<string> {
  const socket = new WebSocket(target.debuggerUrl);
  let nextId = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('Could not inspect browser tab')), {
        once: true,
      });
    });
    const command = async (method: string, params = {}): Promise<Record<string, unknown>> => {
      const id = ++nextId;
      return await new Promise((resolve, reject) => {
        const receive = (event: MessageEvent) => {
          const message = record(JSON.parse(String(event.data)));
          if (message?.id !== id) return;
          clearTimeout(timer);
          socket.removeEventListener('message', receive);
          const result = record(message.result);
          if (result) resolve(result);
          else reject(new Error(`Browser inspection failed for ${method}`));
        };
        const timer = setTimeout(() => {
          socket.removeEventListener('message', receive);
          reject(new Error(`Browser inspection timed out for ${method}`));
        }, 2000);
        socket.addEventListener('message', receive);
        socket.send(JSON.stringify({ id, method, params }));
      });
    };
    let contextId: number | undefined;
    if (target.frame) {
      const tree = record((await command('Page.getFrameTree')).frameTree);
      const child = Array.isArray(tree?.childFrames)
        ? tree.childFrames
            .map((item: unknown) => record(record(item)?.frame))
            .find((frame) => frame?.url === target.frame?.href)
        : undefined;
      if (typeof child?.id !== 'string') throw new Error('Review iframe has not loaded');
      const world = await command('Page.createIsolatedWorld', {
        frameId: child.id,
        worldName: 'cospace-e2e',
      });
      if (typeof world.executionContextId !== 'number')
        throw new Error('Review iframe has no context');
      contextId = world.executionContextId;
    }
    const response = await command('Runtime.evaluate', {
      expression,
      contextId,
      returnByValue: true,
      awaitPromise: true,
    });
    const result = record(response.result);
    if (typeof result?.value !== 'string')
      throw new Error('Review page did not return document text');
    return result.value;
  } finally {
    socket.close();
  }
}

async function openTab(port: number, address: string): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(address)}`, {
    method: 'PUT',
  });
  const tab: unknown = await response.json();
  if (
    typeof tab !== 'object' ||
    tab === null ||
    !('webSocketDebuggerUrl' in tab) ||
    typeof tab.webSocketDebuggerUrl !== 'string'
  )
    throw new Error('Chrome could not open the document page');
  return tab.webSocketDebuggerUrl;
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

try {
  log(`extension ${id}`);
  await mkdir(userData, { recursive: true });
  await mkdir(chromeConfig, { recursive: true });

  // Register the host the way the installer does, then place the manifest where a
  // custom user-data-dir is searched first.
  const install = spawnSync(
    companion,
    ['install-host', '--browser', 'chrome', '--extension-id', id],
    { env: childEnv, encoding: 'utf8' },
  );
  if (install.status !== 0)
    throw new Error(`install-host failed: ${install.stderr || install.stdout}`);
  const installed = path.join(chromeConfig, 'NativeMessagingHosts', `${hostName}.json`);
  const target = path.join(userData, 'NativeMessagingHosts', `${hostName}.json`);
  await mkdir(path.dirname(target), { recursive: true });
  await cp(installed, target);

  const debuggingPort = await startBrowser();
  log('browser is up and the host registered');

  mcp = new McpClient();
  const init = await mcp.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'cospace-e2e', version: '0' },
  });
  if (!(init.result as { capabilities?: unknown } | undefined)?.capabilities)
    throw new Error('initialize returned no capabilities');
  await mcp.notify('notifications/initialized');
  log('MCP initialized');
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
  const catalog = record((await mcp.request('tools/list')).result);
  const tools = Array.isArray(catalog?.tools)
    ? catalog.tools.map((tool: unknown) => record(tool)?.name).sort()
    : [];
  if (JSON.stringify(tools) !== JSON.stringify(expectedTools))
    throw new Error('MCP tool catalog changed');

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

  reviewUrl(created);
  const preview = reviewUrl(read);
  const publicResponse = await fetch(new URL('../invalid/document', preview));
  if (publicResponse.status !== 404) throw new Error('Unknown document route was accepted');
  const otherDocument = await fetch(new URL('document/another-document', preview));
  if (otherDocument.status !== 404) throw new Error('Preview accepted a cross-document route');
  const mutation = await fetch(new URL('document', preview), { method: 'POST' });
  if (mutation.ok) throw new Error('Preview endpoint accepted a write');

  const debuggerUrl = { debuggerUrl: await openTab(debuggingPort, preview.href) };
  await waitFor('standalone review to render', 15000, async () =>
    (await tabText(debuggerUrl)).includes('hello from the end-to-end check') ? true : undefined,
  );

  const documentId = document.id;
  const popup = {
    debuggerUrl: await openTab(debuggingPort, `chrome-extension://${id}/popup.html`),
  };
  await waitFor('document in the extension popup', 10000, async () =>
    (await tabText(popup, "document.querySelector('.document-row') ? 'ready' : ''")) === 'ready'
      ? true
      : undefined,
  );
  await tabText(popup, "document.querySelector('.document-row')?.click(); 'clicked'");
  const extensionReview = await waitFor(
    'popup to open the extension review page',
    10000,
    async () => {
      const response = await fetch(`http://127.0.0.1:${debuggingPort}/json/list`);
      const tabs: unknown = await response.json();
      if (!Array.isArray(tabs)) return undefined;
      const address = `chrome-extension://${id}/review.html?id=${encodeURIComponent(documentId)}`;
      const tab = tabs.map((item: unknown) => record(item)).find((item) => item?.url === address);
      return typeof tab?.webSocketDebuggerUrl === 'string'
        ? { debuggerUrl: tab.webSocketDebuggerUrl }
        : undefined;
    },
  );
  await waitFor('extension review page to render', 12000, async () =>
    (await tabText(extensionReview)).includes('hello from the end-to-end check') ? true : undefined,
  );
  log('popup recent document opened the extension review page');

  sidebarServer = createHttpServer((_, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end(
      `<!doctype html><iframe width="1100" height="800" src="${preview.href}"></iframe>`,
    );
  });
  const sidebarPort = await new Promise<number>((resolve, reject) => {
    sidebarServer?.once('error', reject);
    sidebarServer?.listen(0, '127.0.0.1', () => {
      const address = sidebarServer?.address();
      if (address && typeof address === 'object') resolve(address.port);
      else reject(new Error('Could not open the URL-only sidebar test server'));
    });
  });
  const editor = {
    debuggerUrl: await openTab(debuggingPort, `http://127.0.0.1:${sidebarPort}/`),
    frame: preview,
  };
  await waitFor('URL-only sidebar to render the full editor', 15000, async () =>
    (await tabText(
      editor,
      "document.querySelector('.space-tools-menu-trigger') ? 'ready' : ''",
    )) === 'ready'
      ? true
      : undefined,
  );
  const editorSnapshot = editorResult(
    await editorCall(editor, 'readDocument', { docId: document.id }),
  );
  if (
    typeof editorSnapshot !== 'object' ||
    editorSnapshot === null ||
    !('version' in editorSnapshot) ||
    typeof editorSnapshot.version !== 'number'
  )
    throw new Error('Editor did not load a versioned document');
  for (const [method, args] of [
    ['readDocument', { docId: 'another-document' }],
    ['getDocumentSummaries', { docId: document.id }],
    ['saveInstructions', { docId: document.id, scope: 'global' }],
  ] as const) {
    if ((await editorCall(editor, method, args)).status !== 403)
      throw new Error('Editor permitted access outside its document scope');
  }
  editorResult(
    await editorCall(editor, 'updateDocument', {
      docId: document.id,
      baseVersion: editorSnapshot.version,
      content: '# E2E\n\nhello from the end-to-end check and the editor',
      operationId: crypto.randomUUID(),
    }),
  );
  await waitFor('sidebar edit to sync to the standalone review page', 10000, async () =>
    (await tabText(debuggerUrl)).includes('and the editor') ? true : undefined,
  );
  if ((await tabText(extensionReview, 'document.visibilityState')) !== 'hidden')
    throw new Error('Extension review tab must be hidden to exercise background sync');
  await waitFor('sidebar edit to sync to the hidden extension review page', 10000, async () =>
    (await tabText(extensionReview)).includes('and the editor') ? true : undefined,
  );
  const extensionWrite = await tabText(
    extensionReview,
    `(async () => {
    const docId = ${JSON.stringify(document.id)};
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
  if (extensionWrite !== 'saved') throw new Error('Could not edit from the extension review page');
  await waitFor('extension edit to sync to the Agent side panel', 10000, async () =>
    (await tabText(editor)).includes('and the extension') ? true : undefined,
  );
  log('extension and Agent side panel synchronized edits in both directions');

  editorResult(
    await editorCall(editor, 'saveInstructions', {
      docId: document.id,
      scope: 'document',
      content: 'Document preview test',
      baseVersion: 0,
      operationId: crypto.randomUUID(),
    }),
  );
  if (
    !JSON.stringify(
      editorResult(await editorCall(editor, 'readCollaboration', { docId: document.id })),
    ).includes('Document preview test')
  )
    throw new Error('Document preferences did not persist');
  const foreignWrite = await fetch(new URL('api', preview), {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${sidebarPort}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ method: 'updateDocument', args: { docId: document.id } }),
  });
  if (foreignWrite.ok) throw new Error('Host accepted a cross-origin browser write');
  await tabText(editor, "setTimeout(() => location.reload(), 0); 'reloading'");
  await waitFor('session-free editor after refresh', 10000, async () =>
    (await editorCall(editor, 'readDocument', { docId: document.id })).status === 200
      ? true
      : undefined,
  );
  await waitFor('editor toolbar after refresh', 10000, async () =>
    (await tabText(
      editor,
      "document.querySelector('.space-tools-menu-trigger') ? 'ready' : ''",
    )) === 'ready'
      ? true
      : undefined,
  );
  for (const extension of ['.md', '.docx']) {
    const download = await tabText(
      debuggerUrl,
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
          this.download.endsWith(${JSON.stringify(extension)}) ? 'download' : '');
      };
      document.querySelector('.space-tools-menu-trigger')?.click();
      setTimeout(() => {
        const button = [...document.querySelectorAll('.space-tools-menu-panel button')]
          .find((item) => item.textContent.endsWith(${JSON.stringify(extension)}));
        button?.click();
      }, 0);
    })`,
    );
    if (download !== 'download')
      throw new Error(`Editor export did not produce a ${extension} document`);
  }
  log('URL-only side panel edited the document without a session and recovered on reload');

  const snapshot = (await (await fetch(new URL('document', preview))).json()) as {
    version?: unknown;
    content?: unknown;
  };
  if (typeof snapshot.version !== 'number' || typeof snapshot.content !== 'string')
    throw new Error('Preview snapshot did not return versioned document content');
  const latestVersion = snapshot.version;
  const staleWrite = await editorCall(editor, 'updateDocument', {
    docId: document.id,
    baseVersion: latestVersion - 1,
    content: 'Stale edit',
    operationId: crypto.randomUUID(),
  });
  if (!JSON.stringify(staleWrite.body).includes('VERSION_CONFLICT'))
    throw new Error('Editor did not preserve the kernel version conflict');

  const commentText = 'Created through the document editor';
  const commentFrom = snapshot.content.indexOf('hello');
  editorResult(
    await editorCall(editor, 'createComment', {
      docId: document.id,
      quote: 'hello',
      body: commentText,
      anchor: { from: commentFrom, to: commentFrom + 5, version: latestVersion },
      operationId: crypto.randomUUID(),
    }),
  );
  await waitFor('editor comment to sync to the preview', 10000, async () =>
    (await tabText(debuggerUrl)).includes(commentText) ? true : undefined,
  );
  const comments = editorResult(await editorCall(editor, 'listComments', { docId: document.id }));
  const comment = Array.isArray(comments)
    ? comments.find(
        (item: unknown) =>
          typeof item === 'object' && item !== null && 'body' in item && item.body === commentText,
      )
    : null;
  if (typeof comment?.id !== 'string')
    throw new Error('Comment was not returned by the editor API');
  editorResult(
    await editorCall(editor, 'deleteComment', {
      docId: document.id,
      commentId: comment.id,
      operationId: crypto.randomUUID(),
    }),
  );
  await waitFor('deleted comment to leave the preview', 10000, async () =>
    (await tabText(debuggerUrl)).includes(commentText) ? undefined : true,
  );
  const from = snapshot.content.indexOf('hello');
  if (from < 0) throw new Error('Preview snapshot did not contain the test text');
  const suggested = callResult(
    await mcp.request('tools/call', {
      name: 'space_suggest',
      arguments: {
        docId: document.id,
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
  const updated = await (await fetch(new URL('document', preview))).text();
  if (!updated.includes('Live preview test suggestion'))
    throw new Error('Updated preview snapshot did not include the committed suggestion');
  await waitFor('open preview to update after the suggestion', 15_000, async () => {
    const text = await tabText(debuggerUrl);
    return text.includes('Live preview test suggestion') && text.includes('greetings')
      ? true
      : undefined;
  });
  const batch = callResult(
    await mcp.request('tools/call', {
      name: 'space_suggest_batch',
      arguments: {
        docId: document.id,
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
    await mcp.request('tools/call', {
      name: 'space_suggestion_list',
      arguments: { docId: document.id },
    }),
  );
  if (listed.isError || listed.text.includes('"reviewUrl"'))
    throw new Error('Suggestion listing unexpectedly returned a preview link');
  await waitFor('editor to receive the agent suggestion', 10000, async () =>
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
  await waitFor('accepted suggestion to sync', 10000, async () => {
    const result = await (await fetch(new URL('document', preview))).text();
    return result.includes('greetings from') && !result.includes('Live preview test suggestion')
      ? true
      : undefined;
  });
  await waitFor('embedded review to show the batch suggestion', 10000, async () =>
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
  await waitFor('rejected suggestion to sync', 10000, async () => {
    const result = await (await fetch(new URL('document', preview))).text();
    return result.includes('greetings from') && !result.includes('Batch rejection test suggestion')
      ? true
      : undefined;
  });
  log('standalone and embedded review pages synchronized with MCP suggestions and decisions');

  await stopBrowser();
  const portClosed = await fetch(preview, { signal: AbortSignal.timeout(2000) }).then(
    () => false,
    () => true,
  );
  if (!portClosed) throw new Error('Preview port stayed open after browser shutdown');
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
  if (reconnected.isError || !reconnected.text.includes('greetings from the end-to-end check'))
    throw new Error(`reconnected call failed: ${reconnected.text}`);
  reviewUrl(reconnected);
  log('reconnected and issued a fresh preview link');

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
  sidebarServer?.closeAllConnections();
  sidebarServer?.close();
  mcp?.close();
  chrome?.kill('SIGKILL');
  await rm(home, { recursive: true, force: true }).catch(() => {});
}
