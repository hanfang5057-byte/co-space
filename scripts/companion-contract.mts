/**
 * Capture the CoSpace MCP Companion wire contract from the reference TypeScript
 * implementation.
 *
 * The Rust Companion is a port, not a redesign: it must answer `initialize`,
 * `tools/list`, `skills/list` and every `tools/call` exactly like the reference
 * server. Rather than transcribing zod shapes by hand, this script runs the real
 * `apps/agent-co-space/dist/mcp-entry.mjs` against a stub browser bridge and
 * records the observed JSON-RPC messages as the shared contract fixture.
 *
 * Usage:
 *   node scripts/companion-contract.mts           # rewrite the fixture
 *   node scripts/companion-contract.mts --check   # fail on drift, write nothing
 *
 * The reference build must exist first:
 *   npm run build:browser-companion
 */
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_CO_SPACE_VERSION } from '../apps/agent-co-space/version.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturePath = path.join(root, 'apps/cospace-companion/contract/contract.json');
const checkOnly = process.argv.includes('--check');
const contractSource = JSON.parse(
  await readFile(path.join(root, 'apps/cospace-companion/contract/mcp-contract.json'), 'utf8'),
) as { protocol?: { supported?: unknown } };
const protocolVersionValues = contractSource.protocol?.supported;
if (
  !Array.isArray(protocolVersionValues) ||
  protocolVersionValues.length === 0 ||
  !protocolVersionValues.every((value) => typeof value === 'string')
) {
  throw new Error('mcp-contract.json does not declare supported protocol versions');
}
const protocolVersions: string[] = protocolVersionValues.map(String);

/** Stable document/comment payloads the stub bridge returns for read tools. */
const document = {
  id: 'doc-1',
  title: 'Doc One',
  content: 'Hello world\nSecond line\n',
  version: 3,
  revision: 7,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  suggestions: [
    {
      id: 'sug-1',
      status: 'pending',
      baseVersion: 3,
      from: 0,
      to: 5,
      expected: 'Hello',
      replacement: 'Hi',
      order: 0,
      before: '',
      after: '',
      author: 'agent',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  comments: [
    {
      id: 'c-1',
      status: 'pending',
      docId: 'doc-1',
      quote: 'world',
      body: 'Please improve',
      anchor: { from: 6, to: 11, version: 3 },
      resolved: null,
      stale: false,
    },
  ],
};

const suggestionResult = (id: string) => {
  const suggestion = document.suggestions[0];
  if (!suggestion) throw new Error('contract suggestion missing');
  return { ...suggestion, id };
};

const proposalResult = (id: string) => ({
  docId: document.id,
  id,
  version: document.version,
  suggestion: suggestionResult(id),
});

const bridgeHandlers: Record<string, (args: Record<string, unknown>) => unknown> = {
  readInstructions: (args) => {
    // The bridge envelope carries positional kernel arguments, not named ones.
    const scope = Array.isArray(args.kernelArguments)
      ? String(args.kernelArguments[0] ?? 'global')
      : 'global';
    return {
      scope,
      docId: 'doc-1',
      content: `instructions:${scope}`,
      version: 1,
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
  },
  getTreeSnapshot: () => ({
    treeRevision: 4,
    documents: [
      {
        id: 'doc-1',
        title: 'Doc One',
        version: 3,
        revision: 7,
        pending: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ],
    nodes: [
      {
        kind: 'folder',
        id: 'f-1',
        parentId: null,
        name: '项目',
        sortOrder: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        kind: 'folder',
        id: 'f-2',
        parentId: 'f-1',
        name: '周报',
        sortOrder: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
      {
        kind: 'document',
        id: 'document:doc-1',
        documentId: 'doc-1',
        parentId: 'f-2',
        sortOrder: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ],
  }),
  readReviewDocument: () => document,
  createDocument: () => ({
    id: 'doc-2',
    title: 'New',
    content: '# Hi\n\n',
    version: 1,
    revision: 1,
  }),
  listSuggestions: () => ({
    id: document.id,
    version: document.version,
    suggestions: document.suggestions,
  }),
  propose: () => proposalResult('sug-2'),
  proposeWithComment: () => proposalResult('sug-3'),
  proposeBatchWithComment: () => ({
    docId: document.id,
    baseVersion: document.version,
    results: [
      {
        index: 0,
        operationId: 'contract-batch-operation',
        success: true,
        suggestion: suggestionResult('sug-4'),
      },
    ],
  }),
  cospace_runtime_status: () => ({ accepted: true }),
};

interface Named<T> {
  label: string;
  request: T;
  response: unknown;
}

const transcript: Named<{ method: string; params: unknown }>[] = [];
const bridgeCalls: { method: string; args: unknown }[] = [];
let recordedStatus = false;

async function runCapture(home: string): Promise<void> {
  const profile = 'contract';
  const bridgeDirectory = path.join(home, '.cospace-browser-bridge', profile);
  const socketPath = path.join(bridgeDirectory, 'bridge.sock');
  await mkdir(bridgeDirectory, { recursive: true, mode: 0o700 });

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8');
    let text = '';
    socket.on('data', (chunk: string) => {
      text += chunk;
      const end = text.indexOf('\n');
      while (end >= 0) {
        const line = text.slice(0, end);
        text = text.slice(end + 1);
        let request: { id?: unknown; method?: unknown; args?: unknown };
        try {
          request = JSON.parse(line);
        } catch {
          socket.end();
          return;
        }
        if (typeof request.id !== 'string' || typeof request.method !== 'string') {
          socket.end();
          return;
        }
        // The companion announces itself once when the bridge connects and then
        // repeats the same call on a timer. Record only the first announcement
        // and drop its network-derived `latestVersion`: otherwise the fixture
        // would depend on wall-clock time and on reaching the update manifest.
        const isStatus = request.method === 'cospace.runtime_status';
        if (!isStatus || !recordedStatus) {
          recordedStatus ||= isStatus;
          const args = isStatus ? statusArguments(request.args) : (request.args ?? null);
          bridgeCalls.push({ method: request.method, args });
        }
        const handler = bridgeHandlers[request.method];
        if (!handler) {
          socket.end(
            `${JSON.stringify({
              id: request.id,
              error: { code: 'METHOD_NOT_FOUND', message: 'Review operation unavailable' },
            })}\n`,
          );
          return;
        }
        const args =
          request.args !== null && typeof request.args === 'object'
            ? (request.args as Record<string, unknown>)
            : {};
        socket.end(`${JSON.stringify({ id: request.id, result: handler(args) })}\n`);
        return;
      }
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const child = spawn(
    process.execPath,
    [path.join(root, 'apps/agent-co-space/dist/mcp-entry.mjs')],
    {
      env: { ...process.env, HOME: home, COSPACE_BROWSER_PROFILE: profile },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  const pending = new Map<number, (value: unknown) => void>();
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => (stderr += chunk));
  let exited: number | null | undefined;
  child.once('exit', (code) => {
    exited = code;
    for (const resolve of pending.values()) resolve({ exited: code, stderr });
    pending.clear();
  });
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk;
    let end = buffer.indexOf('\n');
    while (end >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (line.trim()) {
        const message = JSON.parse(line) as { id?: number };
        const resolve = message.id === undefined ? undefined : pending.get(message.id);
        if (resolve && message.id !== undefined) {
          pending.delete(message.id);
          resolve(message);
        }
      }
      end = buffer.indexOf('\n');
    }
  });
  let nextId = 1;
  const request = (method: string, params: unknown): Promise<unknown> => {
    if (exited !== undefined) return Promise.resolve({ exited, stderr });
    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!pending.delete(id)) return;
        resolve({ timedOut: true, method, stderr });
      }, 5000);
      pending.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };
  const notify = (method: string, params?: unknown): void => {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })}\n`,
    );
  };
  const step = async (label: string, method: string, params: unknown): Promise<void> => {
    transcript.push({
      label,
      request: { method, params },
      response: await request(method, params),
    });
  };

  const initialize = (protocolVersion: string) => ({
    protocolVersion,
    capabilities: {},
    clientInfo: { name: 'contract', version: '1.0.0' },
  });
  for (const version of [...protocolVersions].reverse()) {
    await step(`initialize/${version}`, 'initialize', initialize(version));
  }
  for (const version of ['2099-01-01']) {
    await step(`initialize/${version}`, 'initialize', initialize(version));
  }
  await step('initialize', 'initialize', initialize('2025-06-18'));
  notify('notifications/initialized');

  await step('ping', 'ping', {});
  await step('tools/list', 'tools/list', {});
  await step('tools/list/cursor', 'tools/list', { cursor: 'ignored-cursor' });
  await step('skills/list', 'skills/list', {});
  await step('skills/get', 'skills/get', { uri: 'skill://cospace-review/SKILL.md' });
  await step('resources/list', 'resources/list', {});
  await step('resources/read', 'resources/read', { uri: 'skill://cospace-review/SKILL.md' });
  await step('resources/directory/read', 'resources/directory/read', {
    uri: 'skill://cospace-review/',
  });

  const calls: [string, string, unknown][] = [
    ['folder/tree', 'space_folder_list', {}],
    ['folder/tree/page', 'space_folder_list', { limit: 1, cursor: '' }],
    ['document/read', 'space_document_read', { id: 'space:doc-1' }],
    [
      'document/read/range',
      'space_document_read',
      { id: 'space:doc-1', from: 0, to: 5, version: 3 },
    ],
    ['document/create', 'space_document_create', { text: '# Hi', path: '项目/周报' }],
    ['document/create/parent', 'space_document_create', { text: '# Hi', parentId: 'f-1' }],
    ['document/find', 'space_document_find', { docId: 'space:doc-1', version: 3, query: 'line' }],
    ['comment/list', 'space_comment_list', { docId: 'space:doc-1' }],
    [
      'suggest',
      'space_suggest',
      {
        docId: 'space:doc-1',
        baseVersion: 3,
        from: 0,
        to: 5,
        expected: 'Hello',
        replacement: 'Hi',
        commentId: 'c-1',
      },
    ],
    ['suggestion/list', 'space_suggestion_list', { docId: 'space:doc-1' }],
    [
      'suggest/batch',
      'space_suggest_batch',
      {
        docId: 'space:doc-1',
        baseVersion: 3,
        suggestions: [{ from: 0, to: 5, expected: 'Hello', replacement: 'Hi' }],
      },
    ],
    ['error/unknown-tool', 'not_a_tool', {}],
    ['error/invalid-args', 'space_document_read', { id: '' }],
    ['error/version', 'space_document_find', { docId: 'space:doc-1', version: 9, query: 'a' }],
  ];
  for (const [label, name, args] of calls)
    await step(label, 'tools/call', { name, arguments: args });

  await step('error/unknown-method', 'unknown/method', {});

  child.stdin.end();
  await new Promise((resolve) => setTimeout(resolve, 250));
  child.kill();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

// macOS rejects Unix socket paths longer than 104 bytes, and os.tmpdir() is a
// long per-user path; keep the isolated HOME on a short base directory.
const home = await mkdtemp(path.join('/tmp', 'cospace-contract-'));
try {
  await runCapture(home);
} finally {
  await rm(home, { recursive: true, force: true });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function capturedResult(label: string): Record<string, unknown> | undefined {
  const response = transcript.find((entry) => entry.label === label)?.response;
  return isRecord(response) && isRecord(response.result) ? response.result : undefined;
}

const initialize = capturedResult('initialize');
const serverInfo = initialize?.serverInfo;
if (!isRecord(serverInfo) || serverInfo.version !== AGENT_CO_SPACE_VERSION) {
  throw new Error(
    `The reference server did not report version ${AGENT_CO_SPACE_VERSION}. Run npm run build:browser-companion before capturing or checking the contract.`,
  );
}
/** Replace values the companion generates per run so the fixture is stable. */
const GENERATED_ID = /^[0-9A-Za-z]{16}$/;
function normaliseGenerated(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normaliseGenerated);
  if (value === null || typeof value !== 'object') return value;
  const record = value as Record<string, unknown>;
  const normalised: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    normalised[key] =
      GENERATED_ID.test(String(entry)) && /operationId|instanceId|requestId/i.test(key)
        ? '<generated>'
        : normaliseGenerated(entry);
  }
  return normalised;
}

const fixture = {
  schemaVersion: 1,
  /** The reference server build this fixture was captured from. */
  reference: {
    package: 'agent-co-space',
    entry: 'apps/agent-co-space/dist/mcp-entry.mjs',
  },
  transcript,
  bridgeCalls: normaliseGenerated(bridgeCalls),
};
const serialized = `${JSON.stringify(fixture, null, 2)}\n`;

/** Stable projection of the companion's startup announcement. */
function statusArguments(args: unknown): Record<string, unknown> | null {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return null;
  const { latestVersion: _latestVersion, ...stable } = args as Record<string, unknown>;
  return stable;
}

/** Locate the first difference between two JSON values, for the `--check` error. */
function firstDifference(
  expected: unknown,
  actual: unknown,
  path = '$',
): { path: string; expected: string; actual: string } | null {
  const short = (value: unknown) => {
    const text = JSON.stringify(value) ?? String(value);
    return text.length > 160 ? `${text.slice(0, 160)}…` : text;
  };
  if (expected === actual) return null;
  const bothObjects =
    typeof expected === 'object' &&
    expected !== null &&
    typeof actual === 'object' &&
    actual !== null;
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const length = Math.max(expected.length, actual.length);
    for (let index = 0; index < length; index += 1) {
      const difference = firstDifference(expected[index], actual[index], `${path}[${index}]`);
      if (difference) return difference;
    }
    return null;
  }
  if (bothObjects && !Array.isArray(expected) && !Array.isArray(actual)) {
    const keys = new Set([
      ...Object.keys(expected as Record<string, unknown>),
      ...Object.keys(actual as Record<string, unknown>),
    ]);
    for (const key of keys) {
      const difference = firstDifference(
        (expected as Record<string, unknown>)[key],
        (actual as Record<string, unknown>)[key],
        `${path}.${key}`,
      );
      if (difference) return difference;
    }
    return null;
  }
  return { path, expected: short(expected), actual: short(actual) };
}

if (checkOnly) {
  const current = await readFile(fixturePath, 'utf8').catch(() => '');
  /** Canonical JSON: key order must not decide whether the fixture is current. */
  const canonical = (value: unknown): string =>
    JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) return item;
      const record = item as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, record[key]]),
      );
    });
  const sameFixture = (() => {
    try {
      return canonical(JSON.parse(current)) === canonical(fixture);
    } catch {
      return false;
    }
  })();
  if (!sameFixture) {
    console.error(
      'companion-contract: apps/cospace-companion/contract/contract.json is stale; run `npm run capture:companion-contract` and commit the result.',
    );
    try {
      const difference = firstDifference(JSON.parse(current), fixture);
      if (difference)
        console.error(
          `  first difference at ${difference.path}\n  recorded: ${difference.expected}\n  captured: ${difference.actual}`,
        );
    } catch {
      console.error('  the recorded fixture is not valid JSON; regenerate it');
    }
    process.exit(1);
  }
  console.log(`companion-contract: ${transcript.length} recorded exchanges are current`);
} else {
  await mkdir(path.dirname(fixturePath), { recursive: true });
  await writeFile(fixturePath, serialized);
  console.log(
    `companion-contract: wrote ${transcript.length} exchanges and ${bridgeCalls.length} bridge calls to ${path.relative(root, fixturePath)}`,
  );
}
