import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { build } from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');

function reactStub() {
  return {
    createContext: () => ({}),
    createElement: () => ({}),
    cloneElement: (value: unknown) => value,
    isValidElement: () => false,
    forwardRef: (value: unknown) => value,
    Fragment: Symbol('Fragment'),
    useState: (value: unknown) => [typeof value === 'function' ? value() : value, () => {}],
    useReducer: (_reducer: unknown, value: unknown) => [value, () => {}],
    useEffect: () => {},
    useLayoutEffect: () => {},
    useContext: () => ({}),
    useId: () => 'id',
    useRef: (value: unknown) => ({ current: value }),
    useMemo: (create: () => unknown) => create(),
    useCallback: (callback: unknown) => callback,
    useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  };
}

async function loadExtensionNavigation(initialHref: string) {
  const result = await build({
    entryPoints: [path.join(root, 'apps/browser-extension/review-entry.tsx')],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
    jsx: 'automatic',
    loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' },
    external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom/client'],
    logLevel: 'silent',
  });
  const nodeRequire = createRequire(import.meta.url);
  const code = result.outputFiles[0]?.text;
  assert.ok(code);
  const calls: Array<{ method: string; href: string }> = [];
  const location = { href: initialHref };
  const history = {
    pushState(_state: unknown, _title: string, url: string) {
      location.href = url;
      calls.push({ method: 'pushState', href: url });
    },
    replaceState(_state: unknown, _title: string, url: string) {
      location.href = url;
      calls.push({ method: 'replaceState', href: url });
    },
  };
  const module = { exports: {} as Record<string, unknown> };
  const context = vm.createContext({
    module,
    exports: module.exports,
    require(name: string) {
      if (name === 'react') return reactStub();
      if (name === 'react/jsx-runtime' || name === 'react/jsx-dev-runtime')
        return { jsx: () => ({}), jsxs: () => ({}), Fragment: Symbol('Fragment') };
      if (name === 'react-dom/client') return { createRoot: () => ({ render() {} }) };
      if (name.startsWith('node:')) return nodeRequire(name);
      throw new Error(`Unexpected module: ${name}`);
    },
    document: {
      documentElement: { lang: '', style: {} as Record<string, unknown> },
      head: { append() {} },
      title: '',
      getElementById: () => ({}),
      createElement: () => ({
        style: {},
        dataset: {},
        setAttribute() {},
        append() {},
        remove() {},
      }),
      querySelector: () => null,
    },
    location,
    history,
    navigator: { clipboard: { writeText: async () => {} } },
    chrome: {
      i18n: { getMessage: (key: string) => key },
      runtime: {
        onMessage: { addListener() {}, removeListener() {} },
        sendMessage: async () => ({ ok: true, result: { inUse: false } }),
      },
    },
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    console,
    setTimeout,
    clearTimeout,
    process,
    Buffer,
  });
  vm.runInContext(code, context);
  const navigation = module.exports.browserExtensionNavigation as {
    getDocumentId(): string | null;
    setDocumentId(id: string | null, options?: { replace?: boolean }): void;
  };
  assert.ok(navigation);
  return { navigation, location, calls };
}

test('extension review navigation uses encoded id and preserves unrelated query parameters', async () => {
  const nav = await loadExtensionNavigation(
    'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/review.html?keep=1&id=doc%20%E6%96%87%E6%A1%A3&document=legacy#tab',
  );
  assert.equal(nav.navigation.getDocumentId(), 'doc 文档');
  assert.equal(nav.navigation.getDocumentId() === 'legacy', false);

  nav.navigation.setDocumentId('next / 文?x=1');
  assert.equal(nav.calls.at(-1)?.method, 'pushState');
  const pushed = new URL(nav.location.href);
  assert.equal(pushed.searchParams.get('keep'), '1');
  assert.equal(pushed.searchParams.get('id'), 'next / 文?x=1');
  assert.equal(pushed.searchParams.get('document'), 'legacy');
  assert.equal(pushed.hash, '#tab');
  assert.equal(nav.navigation.getDocumentId(), 'next / 文?x=1');

  nav.navigation.setDocumentId(null, { replace: true });
  assert.equal(nav.calls.at(-1)?.method, 'replaceState');
  const cleared = new URL(nav.location.href);
  assert.equal(cleared.searchParams.has('id'), false);
  assert.equal(cleared.searchParams.get('keep'), '1');
  assert.equal(nav.navigation.getDocumentId(), null);
});

test('extension review navigation rejects invalid URLs and empty ids without writing history', async () => {
  const nav = await loadExtensionNavigation(
    'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/review.html?id=&keep=1',
  );
  assert.equal(nav.navigation.getDocumentId(), null);
  nav.navigation.setDocumentId('doc-1');
  assert.equal(nav.navigation.getDocumentId(), 'doc-1');
  const writes = nav.calls.length;
  nav.location.href = 'not a valid URL';
  assert.equal(nav.navigation.getDocumentId(), null);
  nav.navigation.setDocumentId('doc-2');
  assert.equal(nav.calls.length, writes);
  assert.equal(nav.location.href, 'not a valid URL');
});

test(
  'real extension entry restores document selection on Chromium back and forward navigation',
  {
    skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN',
    timeout: 30_000,
  },
  async () => {
    const entry = String.raw`
      history.replaceState(null, '', '/?keep=1&id=doc-a');
      const summaries = [
        {id: 'doc-a', title: 'Alpha', version: 0, revision: 1, pending: 0, createdAt: null, updatedAt: '2026-01-01T00:00:00.000Z'},
        {id: 'doc-b', title: 'Beta', version: 0, revision: 1, pending: 0, createdAt: null, updatedAt: '2026-01-02T00:00:00.000Z'},
      ];
      const documents = {
        'doc-a': {id: 'doc-a', title: 'Alpha', content: '# Alpha\n\nAlpha content', version: 0, revision: 1, createdAt: null, updatedAt: '2026-01-01T00:00:00.000Z', suggestions: [], comments: [], editable: true},
        'doc-b': {id: 'doc-b', title: 'Beta', content: '# Beta\n\nBeta content', version: 0, revision: 1, createdAt: null, updatedAt: '2026-01-02T00:00:00.000Z', suggestions: [], comments: [], editable: true},
      };
      const tree = {
        documents: summaries,
        nodes: [
          {id: 'node-a', kind: 'document', documentId: 'doc-a', parentId: null, sortOrder: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z'},
          {id: 'node-b', kind: 'document', documentId: 'doc-b', parentId: null, sortOrder: 1, createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z'},
        ],
        treeRevision: 1,
      };
      const chromeMock = {
        i18n: {getMessage: () => ''},
        runtime: {
          onMessage: {addListener() {}, removeListener() {}},
          sendMessage: async (message) => {
            if (!message || typeof message !== 'object') return {ok: true, result: null};
            if (message.type === 'bridge-state-query') return {ok: true, result: {inUse: false}};
            if (message.type === 'change-feed-ping') return {ok: true, result: {}};
            if (message.type !== 'review-api') return {ok: true, result: {}};
            if (message.method === 'getTreeSnapshot') return {ok: true, result: structuredClone(tree)};
            if (message.method === 'getDocumentSummaries' || message.method === 'listDocuments')
              return {ok: true, result: structuredClone(summaries)};
            if (message.method === 'readDocument')
              return {ok: true, result: structuredClone(documents[message.args?.docId] ?? null)};
            throw new Error('unexpected review method: ' + message.method);
          },
        },
      };
      Object.defineProperty(window, 'chrome', {value: chromeMock, configurable: true});
      void import('./apps/browser-extension/review-entry.tsx');
    `;
    const selectedLabel = (page: { evaluate(expression: string): Promise<unknown> }) =>
      page.evaluate(
        `document.querySelector('.space-tree-row.is-selected .space-tree-label')?.textContent?.trim() ?? null`,
      );
    const bodyIncludes = (page: { evaluate(expression: string): Promise<unknown> }, text: string) =>
      page.evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`);
    await withBrowserPage(entry, async (page) => {
      await until(
        async () =>
          (await selectedLabel(page)) === 'Alpha' &&
          Boolean(await bodyIncludes(page, 'Alpha content')),
        'the extension entry did not open the requested document',
      );
      assert.equal(
        new URL(String(await page.evaluate('location.href'))).searchParams.get('id'),
        'doc-a',
      );

      await page.evaluate(`(() => {
        const target = [...document.querySelectorAll('.space-tree-label')].find((button) => button.textContent.trim() === 'Beta');
        target.click();
        return true;
      })()`);
      await until(
        async () =>
          (await selectedLabel(page)) === 'Beta' &&
          Boolean(await bodyIncludes(page, 'Beta content')) &&
          new URL(String(await page.evaluate('location.href'))).searchParams.get('id') === 'doc-b',
        'switching documents did not select Beta',
      );

      await page.evaluate('history.back()');
      await until(
        async () =>
          (await selectedLabel(page)) === 'Alpha' &&
          Boolean(await bodyIncludes(page, 'Alpha content')) &&
          new URL(String(await page.evaluate('location.href'))).searchParams.get('id') === 'doc-a',
        'browser back did not restore Alpha in the workbench',
      );

      await page.evaluate('history.forward()');
      await until(
        async () =>
          (await selectedLabel(page)) === 'Beta' &&
          Boolean(await bodyIncludes(page, 'Beta content')) &&
          new URL(String(await page.evaluate('location.href'))).searchParams.get('id') === 'doc-b',
        'browser forward did not restore Beta in the workbench',
      );

      await page.evaluate(`document.querySelector('.space-back').click()`);
      await until(
        async () =>
          Boolean(await page.evaluate(`Boolean(document.querySelector('.space-home'))`)) &&
          (await selectedLabel(page)) === null &&
          new URL(String(await page.evaluate('location.href'))).searchParams.has('id') === false,
        'returning home did not clear the selected document',
      );
      assert.equal(
        new URL(String(await page.evaluate('location.href'))).searchParams.get('keep'),
        '1',
      );
    });
  },
);
