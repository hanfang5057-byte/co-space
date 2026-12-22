/** Small, bounded Chrome DevTools operations over disposable acceptance instances. */
import { createHash } from 'node:crypto';

export interface PageTarget {
  debuggerUrl: string;
  frame?: URL;
}

export interface BrowserTarget {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl: string;
}

export interface PageState {
  url: string;
  title: string;
  ready: string;
  text: string;
  elements: { tag: string; id: string; type: string; label: string; disabled: boolean }[];
}

export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

function localTargets(port: number, timeoutMs = 1500): Promise<BrowserTarget[]> {
  return (async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    if (!response.ok) throw new Error('Browser targets are unavailable');
    const value: unknown = await response.json();
    if (!Array.isArray(value)) throw new Error('Browser targets are invalid');
    return value.flatMap((item) => {
      const row = record(item);
      if (!row) return [];
      const { id, type, url, title, webSocketDebuggerUrl } = row;
      if (
        typeof id !== 'string' ||
        typeof type !== 'string' ||
        typeof url !== 'string' ||
        typeof title !== 'string' ||
        typeof webSocketDebuggerUrl !== 'string' ||
        !webSocketDebuggerUrl.startsWith('ws://127.0.0.1:')
      )
        return [];
      return [{ id, type, url, title, webSocketDebuggerUrl }];
    });
  })();
}

/** List target descriptors from exactly one private browser endpoint. */
export const listTargets = localTargets;

/** List inspectable pages from exactly one private browser endpoint. */
export async function pageTargets(port: number): Promise<BrowserTarget[]> {
  return (await localTargets(port)).filter(
    (target) => target.type === 'page' && target.webSocketDebuggerUrl.length > 0,
  );
}

export type PageKind = 'popup' | 'review';

/** Recognize only the extension popup and review surfaces. */
export function pageKind(url: string): PageKind | undefined {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'chrome-extension:' && parsed.pathname === '/popup.html')
      return 'popup';
    if (parsed.protocol === 'chrome-extension:' && parsed.pathname === '/review.html')
      return 'review';
    if (
      parsed.protocol === 'http:' &&
      parsed.hostname === '127.0.0.1' &&
      parsed.port &&
      parsed.pathname.startsWith('/review/')
    )
      return 'review';
  } catch {}
}

/** Keep identifiers out of URLs returned to an Agent while preserving the page origin. */
export function sanitizedUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'chrome-extension:')
      return 'chrome-extension://' + parsed.host + parsed.pathname;
    if (
      parsed.protocol === 'http:' &&
      parsed.hostname === '127.0.0.1' &&
      parsed.pathname.startsWith('/review/')
    )
      return 'http://' + parsed.host + '/review/<redacted>/';
    return parsed.origin + parsed.pathname;
  } catch {
    return 'about:blank';
  }
}

interface Connection {
  command(method: string, params?: unknown, timeoutMs?: number): Promise<Record<string, unknown>>;
  close(): void;
}

export async function connect(debuggerUrl: string): Promise<Connection> {
  const socket = new WebSocket(debuggerUrl);
  let nextId = 0;
  const pending = new Map<
    number,
    {
      resolve: (value: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  const rejectPending = (message: string) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
    pending.clear();
  };
  socket.addEventListener('message', (event) => {
    let message: Record<string, unknown> | null;
    try {
      message = record(JSON.parse(String(event.data)));
    } catch {
      return;
    }
    if (!message || typeof message.id !== 'number') return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (record(message.error)) entry.reject(new Error('Browser command failed'));
    else entry.resolve(record(message.result) ?? {});
  });
  socket.addEventListener('close', () => rejectPending('Browser page closed'));
  socket.addEventListener('error', () => rejectPending('Browser page is unavailable'));
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Browser page connection timed out')), 2000);
    socket.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
    socket.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error('Browser page is unavailable'));
      },
      { once: true },
    );
  });
  return {
    command(method, params = {}, timeoutMs = 3000) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Browser command timed out: ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        try {
          socket.send(JSON.stringify({ id, method, params }));
        } catch {
          clearTimeout(timer);
          pending.delete(id);
          reject(new Error('Browser page is unavailable'));
        }
      });
    },
    close() {
      rejectPending('Browser page closed');
      socket.close();
    },
  };
}

/** Evaluate an expression in a page (or its review iframe) and require a string result. */
export async function evaluatePage(
  target: PageTarget,
  expression = 'document.body?.textContent ?? ""',
  timeoutMs = 3000,
): Promise<string> {
  const connection = await connect(target.debuggerUrl);
  try {
    let contextId: number | undefined;
    if (target.frame) {
      const tree = record((await connection.command('Page.getFrameTree', {}, timeoutMs)).frameTree);
      const child = Array.isArray(tree?.childFrames)
        ? tree.childFrames
            .map((item: unknown) => record(record(item)?.frame))
            .find((frame) => frame?.url === target.frame?.href)
        : undefined;
      if (typeof child?.id !== 'string') throw new Error('Review frame has not loaded');
      const world = await connection.command(
        'Page.createIsolatedWorld',
        { frameId: child.id, worldName: 'cospace-e2e' },
        timeoutMs,
      );
      if (typeof world.executionContextId !== 'number')
        throw new Error('Review frame has no execution context');
      contextId = world.executionContextId;
    }
    const response = await connection.command(
      'Runtime.evaluate',
      { expression, contextId, returnByValue: true, awaitPromise: true },
      timeoutMs,
    );
    const result = record(response.result);
    if (typeof result?.value !== 'string') throw new Error('Browser page did not return text');
    return result.value;
  } finally {
    connection.close();
  }
}

/** Open a new tab in one private browser and point it at a local page. */
export async function openTarget(port: number, address: string): Promise<BrowserTarget> {
  const response = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
    method: 'PUT',
    signal: AbortSignal.timeout(2000),
  });
  if (!response.ok) throw new Error('Browser could not open a tab');
  const value: unknown = await response.json();
  const tab = record(value);
  if (typeof tab?.id !== 'string' || typeof tab.webSocketDebuggerUrl !== 'string')
    throw new Error('Browser could not open a tab');
  const target: BrowserTarget = {
    id: tab.id,
    type: 'page',
    url: 'about:blank',
    title: '',
    webSocketDebuggerUrl: tab.webSocketDebuggerUrl,
  };
  const connection = await connect(target.webSocketDebuggerUrl);
  try {
    const result = await connection.command('Page.navigate', { url: address });
    if (typeof result.errorText === 'string' && result.errorText)
      throw new Error('Browser could not navigate the new tab');
  } finally {
    connection.close();
  }
  return target;
}

/** Open a new tab and return its debugger URL. */
export async function openTab(port: number, address: string): Promise<string> {
  return (await openTarget(port, address)).webSocketDebuggerUrl;
}

const STATE_EXPRESSION = `(() => {
  const labelOf = (element) =>
    (element.getAttribute('aria-label') ||
      element.getAttribute('placeholder') ||
      element.getAttribute('title') ||
      element.textContent ||
      '')
      .replace(/\\s+/g, ' ')
      .trim()
      .slice(0, 120);
  const controls = [...document.querySelectorAll(
    'button,input,textarea,select,a,[role="button"],[role="textbox"],[contenteditable="true"]'
  )].slice(0, 80).map((element) => ({
    tag: element.tagName.toLowerCase(),
    id: /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(element.id) ? element.id : '',
    type: element instanceof HTMLInputElement ? element.type : '',
    label: labelOf(element),
    disabled:
      element instanceof HTMLButtonElement || element instanceof HTMLInputElement
        ? element.disabled
        : false
  }));
  return JSON.stringify({
    url: location.href,
    title: document.title,
    ready: document.readyState,
    text: (document.body?.innerText ?? '').replace(/\\s+/g, ' ').trim().slice(0, 4000),
    elements: controls
  });
})()`;

/** Read a bounded, content-minimized snapshot of one page. */
export async function readPageState(debuggerUrl: string): Promise<PageState> {
  const raw = await evaluatePage({ debuggerUrl }, STATE_EXPRESSION);
  const value = record(JSON.parse(raw));
  if (
    !value ||
    typeof value.url !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.ready !== 'string' ||
    typeof value.text !== 'string' ||
    !Array.isArray(value.elements)
  )
    throw new Error('Browser page state is invalid');
  const elements = value.elements.flatMap((item) => {
    const row = record(item);
    if (
      !row ||
      typeof row.tag !== 'string' ||
      typeof row.id !== 'string' ||
      typeof row.type !== 'string' ||
      typeof row.label !== 'string' ||
      typeof row.disabled !== 'boolean'
    )
      return [];
    return [{ tag: row.tag, id: row.id, type: row.type, label: row.label, disabled: row.disabled }];
  });
  return {
    url: sanitizedUrl(value.url),
    title: value.title,
    ready: value.ready,
    text: value.text,
    elements,
  };
}

/** Click one CSS selector inside the inspected page. */
export async function clickPage(
  debuggerUrl: string,
  selector: string,
): Promise<{ ok: boolean; reason?: string }> {
  const expression = `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!(element instanceof HTMLElement)) return JSON.stringify({ ok: false, reason: 'element_not_found' });
    if (element.matches(':disabled')) return JSON.stringify({ ok: false, reason: 'element_disabled' });
    element.scrollIntoView({ block: 'center' });
    element.click();
    return JSON.stringify({ ok: true });
  })()`;
  return parseActionResult(await evaluatePage({ debuggerUrl }, expression));
}

/** Replace the value of one editable control and dispatch an input event. */
export async function typePage(
  debuggerUrl: string,
  selector: string,
  text: string,
): Promise<{ ok: boolean; reason?: string }> {
  const expression = `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!(element instanceof HTMLElement)) return JSON.stringify({ ok: false, reason: 'element_not_found' });
    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element.isContentEditable))
      return JSON.stringify({ ok: false, reason: 'element_not_editable' });
    if ((element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) && element.readOnly)
      return JSON.stringify({ ok: false, reason: 'element_read_only' });
    element.focus();
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set;
      if (setter) setter.call(element, ${JSON.stringify(text)});
      else element.value = ${JSON.stringify(text)};
      element.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      element.textContent = ${JSON.stringify(text)};
      element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ${JSON.stringify(text)} }));
    }
    return JSON.stringify({ ok: true });
  })()`;
  return parseActionResult(await evaluatePage({ debuggerUrl }, expression));
}

function parseActionResult(raw: string): { ok: boolean; reason?: string } {
  const value = record(JSON.parse(raw));
  if (typeof value?.ok !== 'boolean') throw new Error('Browser action result is invalid');
  return {
    ok: value.ok,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
  };
}

/** Wait for a selector and/or visible text in the inspected page. */
export async function waitForPage(
  port: number,
  target: BrowserTarget,
  condition: { selector?: string; text?: string },
  timeoutMs: number,
  onMissing: 'target_missing' | 'instance_mismatch',
): Promise<{ ok: boolean; reason?: string }> {
  const expression = `(() => {
    const selectorMatches = ${JSON.stringify(condition.selector ?? null)} === null ||
      document.querySelector(${JSON.stringify(condition.selector ?? null)}) !== null;
    const textMatches = ${JSON.stringify(condition.text ?? null)} === null ||
      (document.body?.innerText ?? '').includes(${JSON.stringify(condition.text ?? null)});
    return JSON.stringify({ ok: selectorMatches && textMatches });
  })()`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    try {
      if ((await listTargets(port)).every((item) => item.id !== target.id))
        return { ok: false, reason: onMissing };
      if (
        parseActionResult(
          await evaluatePage({ debuggerUrl: target.webSocketDebuggerUrl }, expression),
        ).ok
      )
        return { ok: true };
    } catch {
      if ((await listTargets(port)).every((item) => item.id !== target.id))
        return { ok: false, reason: 'target_missing' };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return { ok: false, reason: 'timeout' };
}

/** Capture a PNG screenshot of one page without returning its pixels as text. */
export async function capturePage(debuggerUrl: string): Promise<Buffer> {
  const connection = await connect(debuggerUrl);
  try {
    const result = await connection.command('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
    });
    if (typeof result.data !== 'string') throw new Error('Browser screenshot is unavailable');
    const bytes = Buffer.from(result.data, 'base64');
    if (bytes.length < 8 || bytes.length > 5 * 1024 * 1024)
      throw new Error('Browser screenshot size is invalid');
    return bytes;
  } finally {
    connection.close();
  }
}

/** Derive the stable Chrome extension id from a manifest public key. */
export function extensionIdFromKey(key: string): string | undefined {
  try {
    const digest = createHash('sha256')
      .update(Buffer.from(key, 'base64'))
      .digest('hex')
      .slice(0, 32);
    return [...digest].map((char) => String.fromCharCode(97 + parseInt(char, 16))).join('');
  } catch {
    return undefined;
  }
}

/** The fixed synthetic page used to exercise interaction without private data. */
export const SYNTHETIC_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>CoSpace synthetic acceptance</title></head><body><main><h1>Synthetic acceptance</h1><label for="name">Name</label><input id="name" type="text"><button id="apply" type="button">Apply</button><p id="status">Ready for synthetic input</p></main></body></html>`;

/** Keep an isolated headless page focused for the browser Clipboard API. */
export async function focusPage(debuggerUrl: string): Promise<() => void> {
  const connection = await connect(debuggerUrl);
  try {
    await connection.command('Page.bringToFront');
    await connection.command('Emulation.setFocusEmulationEnabled', { enabled: true });
    return () => connection.close();
  } catch (error) {
    connection.close();
    throw error;
  }
}
