import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createTestHostApi as createHostApi } from './support/node-host-api.ts';
import { createHttpHandler } from '../packages/transport-http/http-handler.ts';
import type { HttpRequest, HttpResponse } from '../packages/transport-http/http-handler.ts';
import { SpaceService } from './support/node-services.ts';
import { isCoSpaceId } from '@cospace/id';
import { TOOL_GUIDANCE } from '../packages/agent-contract/src/index.ts';

type PromptFunction = NonNullable<Parameters<typeof createHostApi>[0]['prompt']>;
type PromptRequest = Parameters<PromptFunction>[0];
type MockRecord = Record<string, unknown>;

function mockField<T>(record: MockRecord, key: string): T {
  const value = record[key];
  if (value === undefined) throw new TypeError(`Missing mock field: ${key}`);
  return value as T;
}

interface RegistrationOptions {
  name?: string;
  key?: string;
  id?: string;
  inject?: () => MockRecord;
}

interface SkillCandidateMock extends MockRecord {
  invocation: { userInvocable: boolean };
}

test('host comment bridge requires explicit action and treats unconfirmed receipt as unknown', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-host-'));
  const sent: PromptRequest[] = [];
  const host = createHostApi({
    home,
    prompt: async (req) => {
      sent.push(req);
      return { accepted: false };
    },
  });
  try {
    const created = await host.dispatch('createDocument', {
      content: 'abcd',
      operationId: 'create',
    });
    const note = await host.dispatch('createComment', {
      docId: created.id,
      quote: 'ab',
      body: 'clarify',
      anchor: { from: 0, to: 2, version: 0 },
    });
    assert.equal(sent.length, 0);
    const payload = {
      docId: created.id,
      sessionId: 'session-1',
      commentIds: [note.id],
      operationId: 'send-1',
    };
    assert.equal((await host.dispatch('sendComments', payload)).status, 'unknown');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.sessionId, 'session-1');
    assert.equal(
      sent[0]!.content[0]!.text,
      `请在 CoSpace 中仅处理评论 ID 列表 ${JSON.stringify([note.id])} 中的待处理评论：space:${encodeURIComponent(created.id)}。`,
    );
    assert.doesNotMatch(sent[0]!.content[0]!.text, /clarify/);
    assert.match(sent[0]!.content[0]!.text, new RegExp(note.id));
    assert.equal((await host.dispatch('sendComments', payload)).status, 'unknown');
    assert.equal(sent.length, 1);
  } finally {
    host.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('HTTP route uses actual service and blocks unknown methods', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-http-'));
  const host = createHostApi({ home, prompt: async () => ({ accepted: true }) });
  try {
    const handler = createHttpHandler(host);
    const invoke = async (method: string, body: unknown) => {
      let output = '',
        status: number | undefined;
      const req = {
        method,
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(JSON.stringify(body));
        },
      };
      const res = {
        writeHead(code: number) {
          status = code;
        },
        end(value?: string) {
          output = value ?? '';
        },
      };
      await handler(req, res, undefined);
      return { status, body: JSON.parse(output) };
    };
    assert.deepEqual((await invoke('POST', { method: 'listDocuments' })).body.result, []);
    const error = await invoke('POST', { method: 'writeDocument' });
    assert.equal(error.status, 400);
    assert.equal(error.body.error.code, 'METHOD_NOT_FOUND');
    // A stale host must be diagnosable: the rejected method is named, but only
    // after re-validation, so arbitrary input never reaches the response.
    assert.equal(error.body.error.details.method, 'writeDocument');
    const hostile = await invoke('POST', { method: 'write document /etc/passwd' });
    assert.equal(hostile.body.error.code, 'METHOD_NOT_FOUND');
    assert.equal(hostile.body.error.details, undefined);
    assert.equal((await invoke('GET', {})).status, 405);
  } finally {
    host.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('the shared handler guards same-origin by default and can leave admission to a host', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-origin-'));
  const host = createHostApi({ home, prompt: async () => ({ accepted: true }) });
  const invoke = async (
    handler: (req: HttpRequest, res: HttpResponse, peer?: unknown) => Promise<void>,
    headers: Record<string, string>,
  ) => {
    let output = '',
      status: number | undefined;
    const req = {
      method: 'POST',
      url: '/cospace-api',
      headers,
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ method: 'listDocuments' }));
      },
    };
    const res = {
      writeHead(code: number) {
        status = code;
      },
      end(value?: string) {
        output = value ?? '';
      },
    };
    await handler(req, res, undefined);
    return { status, body: output ? JSON.parse(output) : null };
  };
  try {
    // Carriers without host admission keep the origin guard.
    const guarded = createHttpHandler(host);
    assert.equal(
      (await invoke(guarded, { origin: 'https://attacker.example', host: '127.0.0.1:43127' }))
        .status,
      403,
    );
    assert.equal(
      (await invoke(guarded, { origin: 'http://127.0.0.1:43127', host: '127.0.0.1:43127' })).status,
      200,
    );
    assert.equal((await invoke(guarded, {})).status, 200);
    // A host-admitted route opts out so the handler never re-decides admission.
    const open = createHttpHandler(host, { sameOriginGuard: false });
    assert.equal(
      (await invoke(open, { origin: 'https://space.example', host: 'proxy.example' })).status,
      200,
    );
  } finally {
    host.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('UI creates an untitled document with an empty body and replays its operation', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-create-'));
  const host = createHostApi({ home, prompt: async () => ({ accepted: true }) });
  try {
    const first = await host.dispatch('createDocument', {
      title: '未命名文档',
      operationId: 'ui-create-1',
    });
    assert.match(first.id, /^[0-9a-f]{8}-[0-9a-f-]{27}$/i);
    assert.equal(first.title, '未命名文档');
    const list = await host.dispatch('listDocuments');
    assert.equal(list.length, 1);
    assert.equal(list[0]!.title, '未命名文档');
    const doc = await host.dispatch('readDocument', { docId: first.id });
    assert.equal(doc!.content, '# 未命名文档\n\n\n');
    const again = await host.dispatch('createDocument', {
      title: '未命名文档',
      operationId: 'ui-create-1',
    });
    assert.equal(again.id, first.id);
    assert.equal((await host.dispatch('listDocuments')).length, 1);
    const second = await host.dispatch('createDocument', {
      title: '未命名文档',
      operationId: 'ui-create-2',
    });
    assert.notEqual(second.id, first.id);
    assert.equal((await host.dispatch('listDocuments')).length, 2);
    await assert.rejects(
      host.dispatch('createDocument', { title: '  ', operationId: 'ui-create-empty' }),
      { code: 'INVALID_INPUT' },
    );
  } finally {
    host.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('host folder creation ignores caller IDs and replays by operation ID', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-folder-host-'));
  const host = createHostApi({ home, prompt: async () => ({ accepted: true }) });
  try {
    const first = await host.dispatch('createFolder', {
      id: 'caller-chosen-folder',
      name: 'Plans',
      parentId: null,
      baseTreeRevision: 0,
      operationId: 'folder-host-create',
    });
    assert.equal(isCoSpaceId(first.id), true);
    assert.notEqual(first.id, 'caller-chosen-folder');
    const replay = await host.dispatch('createFolder', {
      id: 'different-caller-id',
      name: 'Plans',
      parentId: null,
      baseTreeRevision: 0,
      operationId: 'folder-host-create',
    });
    assert.equal(replay.id, first.id);
    assert.equal(
      (await host.dispatch('getTreeSnapshot')).nodes.filter((node) => node.kind === 'folder')
        .length,
      1,
    );
    await assert.rejects(
      host.dispatch('createFolder', {
        name: 'Other',
        parentId: null,
        baseTreeRevision: 0,
        operationId: 'folder-host-create',
      }),
      { code: 'OPERATION_ID_CONFLICT' },
    );
  } finally {
    host.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('client bundle registers Space panel, picker action, and reference serialization', async () => {
  const { readFile } = await import('node:fs/promises');
  const vm = await import('node:vm');
  const bundle = await readFile(new URL('../adapters/dsh/client.js', import.meta.url), 'utf8');
  let descriptor: MockRecord | undefined;
  const created: Array<{ dataset: Record<string, string> }> = [];
  const context = {
    window: {
      __ModuleLoader__: {
        load: (value: MockRecord) => {
          descriptor = value;
        },
      },
    },
    document: {
      createElement: () => {
        const element = { dataset: {} as Record<string, string>, remove() {} };
        created.push(element);
        return element;
      },
      documentElement: { style: {} },
      body: { style: {} },
      head: { append: () => {} },
    },
    console,
  };
  vm.runInNewContext(bundle, context);
  const react = {
    createContext: () => ({}),
    forwardRef: (fn: (...args: unknown[]) => unknown) => fn,
    createElement: () => undefined,
    useCallback: () => undefined,
    useEffect: () => undefined,
    useMemo: () => undefined,
    useRef: () => undefined,
    useState: () => undefined,
    useSyncExternalStore: () => undefined,
  };
  const factory = mockField<(load: (name: string) => unknown) => { apply(context: unknown): void }>(
    descriptor!,
    'factory',
  );
  const plugin = factory((name: string) =>
    name === 'react'
      ? react
      : name === 'react/jsx-runtime'
        ? { jsx: () => undefined, jsxs: () => undefined }
        : {},
  );
  const registrations: MockRecord[] = [],
    sources: MockRecord[] = [],
    commands: MockRecord[] = [],
    rules: MockRecord[] = [],
    tabTypes: MockRecord[] = [],
    opened: string[] = [],
    cardBodies: MockRecord[] = [];
  const ctx: MockRecord = {
    uiSession: { adapter: { current: {} } },
    actionCards: {
      register: (descriptor: MockRecord) => {
        cardBodies.push(descriptor);
        return () => {};
      },
    },
    sidebarRight: {
      openResource: (address: string) => {
        opened.push(address);
      },
    },
    sidebarRightTabs: {
      register: (definition: MockRecord) => {
        tabTypes.push(definition);
        return () => {};
      },
    },
    uiConversation: {
      userText: {
        register: (rule: MockRecord) => {
          rules.push(rule);
          return () => {};
        },
      },
    },
    slots: {
      inject: (_name: string, fn: (...args: unknown[]) => unknown) => fn(),
      register: (options: MockRecord, component: unknown) => {
        registrations.push({ options, component });
        return () => {};
      },
    },
    inputTriggers: {
      registerSource: (source: MockRecord) => {
        sources.push(source);
        return () => {};
      },
    },
    commandUi: {
      register: (command: MockRecord) => {
        commands.push(command);
        return () => {};
      },
    },
    locale: { bind: () => (key: string) => key, register: () => () => {} },
    sessions: {},
    conversation: {},
    get: (name: string) => ctx[name],
    inject: (_deps: string[], fn: (scope: unknown) => unknown) => fn(ctx),
    effect: (fn: () => unknown) => fn(),
  };
  plugin.apply(ctx);
  assert.ok(
    created.some((element) => element.dataset.cospace === 'theme'),
    'the client entry owns its stylesheet',
  );
  assert.ok(
    registrations.some((x) => {
      const options = mockField<RegistrationOptions>(x, 'options');
      return options.name === 'main' && options.key === 'spaces';
    }),
  );
  assert.ok(
    registrations.some((x) => {
      const options = mockField<RegistrationOptions>(x, 'options');
      return options.name === 'sidebar.panellist' && options.id === 'spaces';
    }),
  );
  assert.ok(
    registrations.some((x) => {
      const options = mockField<RegistrationOptions>(x, 'options');
      return options.name === 'conversation.user.text.node' && options.key === 'space-document';
    }),
  );
  assert.ok(
    registrations.some((x) => {
      const options = mockField<RegistrationOptions>(x, 'options');
      return options.name === 'sidebar.right.pane.tab' && options.key === 'dsh-plugin-space';
    }),
  );
  assert.ok(
    registrations.some((x) =>
      (() => {
        const options = mockField<RegistrationOptions>(x, 'options');
        return (
          options.name === 'sidebar.right.pane.tab.title' && options.key === 'dsh-plugin-space'
        );
      })(),
    ),
  );
  assert.equal(mockField<string>(tabTypes[0]!, 'kind'), 'space-document');
  assert.equal(mockField<string[]>(tabTypes[0]!, 'patterns')[0], 'dsh-resource://space/**');
  const card = registrations.find((x) => {
    const options = mockField<RegistrationOptions>(x, 'options');
    return options.name === 'conversation.user.text.node' && options.key === 'space-document';
  })!;
  const cardAdapter = mockField<MockRecord>(
    mockField<RegistrationOptions>(card, 'options').inject!(),
    'adapter',
  );
  const cardNavigation = mockField<MockRecord>(cardAdapter, 'navigation');
  mockField<(id: string) => void>(cardNavigation, 'openDocument')('doc-1');
  assert.deepEqual(opened, ['dsh-resource://space/doc-1']);
  const rule = rules.find((x) => mockField<string>(x, 'id') === 'space-document');
  assert.ok(rule);
  const match = mockField<(text: string, offset: number) => MockRecord | undefined>(rule, 'match');
  const node = match('space:doc-1 请改写', 0);
  assert.ok(node);
  assert.equal(node.id, 'space-document');
  assert.equal(node.start, 0);
  assert.equal(node.end, 11);
  assert.equal(mockField<string>(mockField<MockRecord>(node, 'data'), 'docId'), 'doc-1');
  const following = match('前面 space:doc-1。后面', 0);
  assert.ok(following);
  assert.equal(mockField<string>(mockField<MockRecord>(following, 'data'), 'docId'), 'doc-1');
  assert.equal(match('xspace:doc-1', 0), undefined);
  assert.equal(mockField<string>(commands[0]!, 'name'), 'space');
  assert.equal(typeof mockField<unknown>(commands[0]!, 'icon'), 'function');
  const codec = mockField<MockRecord>(sources[0]!, 'codec');
  assert.equal(
    await mockField<(value: string) => Promise<string>>(codec, 'serialize')('space:one%20two'),
    'space:one%20two',
  );
  assert.equal(
    mockField<(ctx: unknown, value: MockRecord) => boolean>(sources[0]!, 'openReference')(
      {},
      { ref: 'space:doc-2' },
    ),
    true,
  );
  assert.equal(opened.at(-1), 'dsh-resource://space/doc-2');
  // The @ menu inserts through the shared reference payload.
  assert.equal(typeof mockField<unknown>(sources[0]!, 'candidates'), 'function');
  const picked = mockField<(value: MockRecord) => MockRecord>(
    sources[0]!,
    'onPick',
  )({
    candidate: { name: 'doc-9', label: '文档九', value: 'doc-9' },
  });
  // A chip routes to its source by name, so the payload must carry that exact name.
  const insert = mockField<MockRecord>(picked, 'insert');
  assert.equal(mockField<string>(insert, 'source'), mockField<string>(sources[0]!, 'name'));
  assert.equal(mockField<string>(insert, 'ref'), 'space:doc-9');
  assert.equal(mockField<string>(insert, 'label'), '文档九');
  assert.equal(mockField<string>(insert, 'appearance'), 'file');
  // One right-sidebar tab per document, retained across tab switches.
  assert.equal(mockField<boolean>(tabTypes[0]!, 'multiple'), true);
  assert.equal(mockField<boolean>(tabTypes[0]!, 'keepMounted'), true);
  // /space opens the themed picker for the captured Session; the overlay owns the dialog.
  const overlay = registrations.find(
    (x) => mockField<RegistrationOptions>(x, 'options').name === 'shell.overlay',
  );
  assert.ok(overlay);
  const overlayOptions = mockField<RegistrationOptions>(overlay, 'options');
  assert.equal(overlayOptions.id, 'dsh-plugin-space');
  const picker = mockField<MockRecord>(overlayOptions.inject!(), 'picker');
  const getSnapshot = mockField<() => MockRecord>(picker, 'getSnapshot');
  const closed = getSnapshot();
  assert.equal(mockField<boolean>(closed, 'open'), false);
  assert.equal(mockField<unknown>(closed, 'sessionId'), null);
  mockField<(value: MockRecord) => void>(
    mockField<MockRecord>(commands[0]!, 'ui'),
    'run',
  )({ sessionId: 'session-1' });
  const openedPicker = getSnapshot();
  assert.equal(mockField<boolean>(openedPicker, 'open'), true);
  assert.equal(mockField<string>(openedPicker, 'sessionId'), 'session-1');
  // P2: the review page's prompts entry, the per-tool cards and the tab menu.
  const adapter = mockField<MockRecord>(
    mockField<RegistrationOptions>(card, 'options').inject!(),
    'adapter',
  );
  assert.equal(mockField<boolean>(mockField<MockRecord>(adapter, 'prompts'), 'mcpReady'), true);
  const navigation = mockField<MockRecord>(adapter, 'navigation');
  const getDocumentId = mockField<() => string | null>(navigation, 'getDocumentId');
  assert.equal(getDocumentId(), null);
  const createDocumentLink = mockField<(id: string) => string>(navigation, 'createDocumentLink');
  const parseDocumentLink = mockField<(address: string) => string | null>(
    navigation,
    'parseDocumentLink',
  );
  const encodedId = '文档 / one?x=1';
  const link = createDocumentLink(encodedId);
  assert.equal(link, `dsh-resource://space/${encodeURIComponent(encodedId)}`);
  assert.equal(parseDocumentLink(link), encodedId);
  for (const invalid of ['', 'https://example.test/doc', 'dsh-resource://space/', 'not-a-link'])
    assert.equal(parseDocumentLink(invalid), null);
  const seen: Array<string | null> = [];
  let followed: string | null = null;
  const unsubscribe = mockField<(listener: (next: string | null) => void) => () => void>(
    navigation,
    'subscribeDocumentId',
  )((next: string | null) => {
    seen.push(next);
    followed = next;
  });
  const setDocumentId = mockField<(id: string | null) => void>(navigation, 'setDocumentId');
  setDocumentId('doc-3');
  assert.equal(getDocumentId(), 'doc-3');
  mockField<(id: string) => void>(navigation, 'openDocumentInPage')('doc-4');
  assert.equal(getDocumentId(), 'doc-4');
  assert.equal(followed, 'doc-4');
  setDocumentId(null);
  assert.equal(getDocumentId(), null);
  assert.equal(followed, null);
  assert.deepEqual(seen, ['doc-3', 'doc-4', null]);
  unsubscribe();
  setDocumentId('doc-5');
  assert.deepEqual(seen, ['doc-3', 'doc-4', null]);
  assert.deepEqual(
    registrations
      .filter((x) => mockField<RegistrationOptions>(x, 'options').name === 'tool.call.toolview')
      .map((x) => mockField<RegistrationOptions>(x, 'options').key),
    [
      'space_document_create',
      'space_document_read',
      'space_suggest',
      'space_suggest_batch',
      'space_suggestion_list',
      'space_comment_list',
    ],
  );
  assert.deepEqual(
    registrations
      .filter(
        (x) => mockField<RegistrationOptions>(x, 'options').name === 'sidebar.right.tab.menu.item',
      )
      .map((x) => mockField<RegistrationOptions>(x, 'options').id),
    [
      'space-copy-reference',
      'space-copy-link',
      'space-open-in-page',
      'space-export-markdown',
      'space-export-docx',
    ],
  );
  assert.equal(cardBodies.length, 1);
  assert.equal(cardBodies[0]!.action, 'cospace-review');
  assert.equal(typeof cardBodies[0]!.Body, 'function');
});

test('plugin registers native agent tools and the web route against the same home and disposes them', async () => {
  const { apply } = await import('../adapters/dsh/index.ts');
  const home = mkdtempSync(path.join(tmpdir(), 'space-apply-'));
  const disposers: Array<() => void> = [];
  const registeredTools: MockRecord[] = [];
  const routes: MockRecord[] = [];
  const sections: MockRecord[] = [];
  const kinds: MockRecord[] = [];
  const providers: Array<MockRecord> = [];
  const ctx = {
    get: () => undefined,
    inject: (_deps: string[], fn: (scope: unknown) => unknown) => fn(ctx),
    effect: (fn: () => unknown) => {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose as () => void);
    },
    tools: {
      register: (definition: MockRecord) => {
        registeredTools.push(definition);
        return () => {};
      },
    },
    webServer: {
      register: (route: MockRecord) => {
        routes.push(route);
        return () => {};
      },
    },
    systemPrompt: {
      section: (section: MockRecord) => {
        sections.push(section);
        return () => {};
      },
      getSectionOrder: (name: string) => (name === 'MCP_SERVERS' ? 3100 : 0),
    },
    actionCards: {
      register: (kind: MockRecord) => {
        kinds.push(kind);
        return () => {};
      },
      record: () => {},
      skillProvider:
        (candidate: MockRecord, get: (skill: MockRecord) => Promise<MockRecord>) => () => ({
          name: candidate.provider,
          list: async () => [candidate],
          get,
        }),
    },
    skills: {
      registerProvider: (create: (input: { signal: AbortSignal }) => MockRecord) => {
        providers.push(create({ signal: new AbortController().signal }));
        return () => {};
      },
    },
  };

  try {
    apply(ctx as unknown as Parameters<typeof apply>[0], { home });
    assert.deepEqual(
      registeredTools.map((definition) => mockField<string>(definition, 'name')).sort(),
      [
        'space_comment_list',
        'space_document_create',
        'space_document_find',
        'space_document_read',
        'space_folder_list',
        'space_suggest',
        'space_suggest_batch',
        'space_suggestion_list',
      ],
    );
    for (const definition of registeredTools) {
      assert.equal(typeof mockField<unknown>(definition, 'description'), 'string');
      const parameters = mockField<MockRecord>(definition, 'parameters');
      assert.ok(parameters && parameters.type === 'object');
      assert.equal(
        mockField<MockRecord>(mockField<MockRecord>(definition, 'output'), 'schema').type,
        'object',
      );
      // The host projects parameters through a lossless-JSON snapshot that
      // rejects non-enumerable own keys and `$schema` preambles.
      assert.deepEqual(JSON.parse(JSON.stringify(parameters)), parameters);
      assert.ok(
        Reflect.ownKeys(parameters).every((key) =>
          Object.prototype.propertyIsEnumerable.call(parameters, key),
        ),
      );
      assert.equal(parameters.$schema, undefined);
    }
    // Success renders one JSON text block, the payload the client cards parse.
    const read = registeredTools.find(
      (definition) => mockField<string>(definition, 'name') === 'space_document_read',
    )!;
    assert.deepEqual(
      mockField<(ctx: MockRecord, args: MockRecord) => unknown>(
        mockField<MockRecord>(read, 'output'),
        'render',
      )({}, { id: 'doc-1' }),
      [{ type: 'text', text: '{"id":"doc-1"}' }],
    );
    // A failure carries the public error code in the thrown message.
    await assert.rejects(
      mockField<(args: MockRecord) => Promise<unknown>>(read, 'execute')({ id: 'space:missing' }),
      /DOCUMENT_NOT_FOUND/,
    );
    assert.equal(mockField<string>(routes[0]!, 'path'), '/cospace-api');
    const created = await mockField<(args: MockRecord) => Promise<MockRecord>>(
      registeredTools.find(
        (definition) => mockField<string>(definition, 'name') === 'space_document_create',
      )!,
      'execute',
    )({ text: '# In process', operationId: 'in-process-create' });
    let status: number | undefined, body: string | undefined;
    const request = {
      method: 'POST',
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(
          JSON.stringify({
            method: 'readDocument',
            args: { docId: mockField<string>(created, 'id') },
          }),
        );
      },
    };
    await mockField<
      (request: HttpRequest, response: HttpResponse, peer?: unknown) => Promise<void>
    >(routes[0]!, 'handler')(
      request,
      {
        writeHead(code: number) {
          status = code;
        },
        end(value?: string) {
          body = value ?? '';
        },
      },
      { principal: { kind: 'owner' } },
    );
    assert.equal(status, 200);
    assert.equal(JSON.parse(body!).result.content, '# In process');
    // The behavioral guidance reaches the assembled system prompt verbatim, so
    // the DSH host and the browser Companion teach the same text.
    assert.equal(mockField<string>(sections[0]!, 'text'), TOOL_GUIDANCE);
    // The review card kind and its model-only skill are registered on the same
    // document service as the UI API.
    assert.equal(kinds.length, 1);
    assert.equal(mockField<string>(kinds[0]!, 'action'), 'cospace-review');
    assert.deepEqual(Object.keys(mockField<MockRecord>(kinds[0]!, 'verbs')), ['accept-all']);
    assert.equal(providers.length, 1);
    const [skill] = await mockField<() => Promise<SkillCandidateMock[]>>(providers[0]!, 'list')();
    assert.ok(skill);
    assert.equal(skill.invocation.userInvocable, false);
    const definition = await mockField<(candidate: SkillCandidateMock) => Promise<MockRecord>>(
      providers[0]!,
      'get',
    )(skill);
    assert.match(mockField<string>(definition, 'content'), /"action":"cospace-review"/);
  } finally {
    for (const dispose of disposers.reverse()) dispose?.();
    rmSync(home, { recursive: true, force: true });
  }
});

test('the UI can read the signed-in account without exposing credentials', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-user-'));
  const host = createHostApi({
    home,
    getUser: async () => ({ signedIn: true, name: 'Ada', avatarUrl: 'https://example.com/a.png' }),
  });
  const failing = createHostApi({
    home,
    getUser: async () => {
      throw new Error('offline');
    },
  });
  const localized = createHostApi({
    home,
    getUser: async (locale) => ({ signedIn: true, locale }),
  });
  try {
    assert.deepEqual(await host.dispatch('getUser'), {
      signedIn: true,
      name: 'Ada',
      avatarUrl: 'https://example.com/a.png',
    });
    assert.equal(await failing.dispatch('getUser'), null);
    // The caller's UI language reaches the account reader unchanged.
    assert.deepEqual(await localized.dispatch('getUser', { locale: 'en' }), {
      signedIn: true,
      locale: 'en',
    });
  } finally {
    host.close();
    failing.close();
    localized.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('sending without a conversation resolves a target once and reuses it on retry', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-target-'));
  const sent: PromptRequest[] = [];
  let resolved = 0;
  const host = createHostApi({
    home,
    prompt: async (request) => {
      sent.push(request);
      return { accepted: true };
    },
    resolveTarget: async () => {
      resolved++;
      return {
        sessionId: 'created-session',
        created: true,
        workspace: { workspaceId: 'w1', title: 'Workspace' },
      };
    },
  });
  try {
    const created = await host.dispatch('createDocument', {
      content: '# D\n\nhello',
      operationId: 'create',
    });
    const docId = created.id;
    const note = await host.dispatch('createComment', {
      docId,
      quote: 'hello',
      body: 'clarify',
      anchor: { from: 5, to: 10, version: 0 },
    });
    const payload = { docId, commentIds: [note.id], operationId: 'send-no-session' };
    const first = await host.dispatch('sendComments', payload);
    assert.equal(first.status, 'sent');
    assert.equal(first.sessionId, 'created-session');
    assert.equal(first.createdSession, true);
    assert.equal(first.workspace?.workspaceId, 'w1');
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.sessionId, 'created-session');
    assert.ok(sent[0]!.content[0]!.text.includes(JSON.stringify([note.id])));
    assert.doesNotMatch(sent[0]!.content[0]!.text, /clarify/);
    assert.equal(resolved, 1);
    const retry = await host.dispatch('sendComments', payload);
    assert.equal(retry.status, 'sent');
    assert.equal(retry.sessionId, 'created-session');
    assert.equal(sent.length, 1);
    assert.equal(resolved, 1);
  } finally {
    host.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('document deletion honors kernel send state and removes document-scoped instructions', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-delete-'));
  const host = createHostApi({ home, prompt: async () => ({ accepted: true }) });
  try {
    const created = await host.dispatch('createDocument', {
      title: 'Delete me',
      operationId: 'delete-create',
    });
    const doc = await host.dispatch('readDocument', { docId: created.id });
    const quote = 'Delete me';
    const note = await host.dispatch('createComment', {
      docId: created.id,
      quote,
      body: 'retain?',
      anchor: { from: 2, to: 2 + quote.length, version: doc!.version },
    });
    await host.dispatch('saveInstructions', {
      scope: 'document',
      docId: created.id,
      content: 'Keep concise',
      baseVersion: 0,
      operationId: 'delete-instructions',
    });
    await host.dispatch('saveInstructions', {
      scope: 'global',
      content: 'Global preference',
      baseVersion: 0,
      operationId: 'global-instructions',
    });
    await host.kernel.prepareSend({
      docId: created.id,
      commentIds: [note.id],
      sessionId: 'session-1',
      operationId: 'delete-send',
    });
    await assert.rejects(
      host.dispatch('deleteDocument', { docId: created.id, operationId: 'delete-while-sending' }),
      { code: 'COMMENT_BUSY' },
    );
    assert.equal(
      (await host.kernel.readReviewDocument(created.id))?.comments[0]?.status,
      'sending',
    );
    await host.kernel.finishSend({ operationId: 'delete-send', status: 'failed' });
    assert.deepEqual(
      await host.dispatch('deleteDocument', {
        docId: created.id,
        operationId: 'delete-after-send',
      }),
      { id: created.id, deleted: true, treeRevision: 2 },
    );
    assert.equal(await host.kernel.readReviewDocument(created.id), null);
    assert.equal(await host.kernel.readInstructions('document', created.id), null);
    assert.equal(
      ((await host.kernel.readInstructions('global')) as { content: string } | null)?.content,
      'Global preference',
    );
  } finally {
    host.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('unsupported unmarked databases fail closed without dropping legacy tables', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-schema-'));
  const db = new DatabaseSync(path.join(home, 'review.sqlite'));
  db.exec(
    "CREATE TABLE review_documents(id TEXT PRIMARY KEY, version INTEGER NOT NULL, content TEXT NOT NULL); INSERT INTO review_documents VALUES('legacy',0,'keep me');",
  );
  db.close();
  try {
    assert.throws(() => new SpaceService(home), /Unmarked or unsupported review database/);
    const verify = new DatabaseSync(path.join(home, 'review.sqlite'));
    try {
      assert.equal(
        verify.prepare('SELECT content FROM review_documents WHERE id=?').get('legacy')?.content,
        'keep me',
      );
    } finally {
      verify.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('new conversation choice resolves a different target and preserves it on replay', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-new-target-'));
  const resolved: MockRecord[] = [],
    sent: PromptRequest[] = [];
  const host = createHostApi({
    home,
    resolveTarget: async (request) => {
      resolved.push(request);
      return { sessionId: 'new', created: true };
    },
    prompt: async (request) => {
      sent.push(request);
      return { accepted: true };
    },
  });
  try {
    const created = await host.dispatch('createDocument', {
      content: '# D\n\nhello',
      operationId: 'create',
    });
    const comment = await host.dispatch('createComment', {
      docId: created.id,
      quote: 'hello',
      body: 'review',
      anchor: { from: 5, to: 10, version: 0 },
    });
    const payload = {
      docId: created.id,
      commentIds: [comment.id],
      newSessionFrom: 'current',
      forceNew: true,
      operationId: 'new-send',
    };
    const result = await host.dispatch('sendComments', payload);
    assert.equal(result.sessionId, 'new');
    assert.equal(sent[0]!.sessionId, 'new');
    assert.deepEqual(resolved, [
      { operationId: 'new-send', forceNew: true, excludeSessionId: 'current' },
    ]);
    await host.dispatch('sendComments', payload);
    assert.equal(resolved.length, 1);
    assert.equal(sent.length, 1);
  } finally {
    host.close();
    rmSync(home, { recursive: true, force: true });
  }
});
