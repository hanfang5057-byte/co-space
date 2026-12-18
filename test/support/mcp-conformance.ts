/**
 * Shared cross-language MCP conformance runner.
 *
 * Each fixture scenario runs once through the real TypeScript MCP server and
 * once through the real Rust Companion MCP process. The Rust Companion talks
 * over its production private socket protocol to a second independently seeded
 * TypeScript Review Kernel running SQLite, so both paths exercise real domain
 * state, transaction and replay rules rather than stub return values.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { isCoSpaceId } from '@cospace/id';
import { SkillCatalog, memorySkillFiles } from '@modelcontextprotocol/server/ext/skills';
import { AGENT_CO_SPACE_VERSION } from '../../apps/agent-co-space/version.ts';
import { cospaceReviewSkill } from '../../packages/agent-contract/src/index.ts';
import { ReviewKernel } from '../../packages/review-core/index.ts';
import { SqliteReviewStorage } from '../../packages/storage-sqlite/src/review-storage.ts';
import { createKernelReviewToolService } from '../../packages/transport-mcp/kernel-service.ts';
import { createToolSpecs } from '../../packages/transport-mcp/handlers.ts';
import type { ReviewToolService } from '../../packages/transport-mcp/service.ts';
import { normalizeMcpSessionAuthor } from '../../packages/transport-mcp/tool-contract.ts';
import {
  dispatchKernelBridgeCall,
  unpackKernelArguments,
} from '../../packages/transport-mcp/kernel-bridge.ts';
import { createMcpServer } from '../../packages/transport-mcp/server.ts';
import { toToolDefinition } from '../../adapters/dsh/server/native-tools.ts';
import {
  MCP_TOOL_DEFINITIONS,
  type McpToolDefinition,
} from '../../packages/transport-mcp/tool-contract.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixedNow = '2026-01-01T00:00:00.000Z';
export const companionBinaryPath =
  process.env.COSPACE_COMPANION_BIN ??
  path.join(root, 'apps/cospace-companion/target/debug/cospace-companion');

let companionProfileCounter = 0;
const idFactory = () => {
  let sequence = 0;
  return () => `D${String(++sequence).padStart(15, '0')}`;
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const clone = <T>(value: T): T => structuredClone(value);
const resolvePath = (value: unknown, parts: readonly string[]): unknown => {
  let current: unknown = value;
  for (const part of parts) {
    if (Array.isArray(current) && /^\d+$/u.test(part)) current = current[Number(part)];
    else if (isRecord(current) && part in current) current = current[part];
    else return undefined;
  }
  return current;
};

export const mcpContractRoot = root;
export interface ConformanceStepExpectation {
  success: boolean;
  equals?: unknown;
  error?: Record<string, unknown>;
  schemaError?: { path: string; reason?: string };
  protocolError?: { code?: number; message?: string };
}
export interface ConformanceStateCheck {
  kind:
    | 'document'
    | 'comment'
    | 'suggestion'
    | 'documentCount'
    | 'commentCount'
    | 'suggestionCount'
    | 'treeRevision'
    | 'instructions';
  target?: string;
  document?: string;
  field?: string;
  scope?: 'global' | 'document';
  equals: unknown;
}
export interface ConformanceScenario {
  id: string;
  description?: string;
  clientInfo?: { name: string; version: string };
  seed?: {
    folders?: Array<{ key: string; name: string; parent?: string }>;
    documents?: Array<{
      key: string;
      content?: string;
      repeat?: { text: string; count: number; separator?: string };
    }>;
    comments?: Array<{
      key: string;
      document: string;
      from: number;
      to: number;
      quote: string;
      body: string;
      version?: number;
      operationId?: string;
    }>;
    suggestions?: Array<{
      key: string;
      document: string;
      baseVersion: number;
      from: number;
      to: number;
      expected: string;
      replacement: string;
      operationId: string;
      commentKey?: string;
      author?: string;
      explanation?: string;
    }>;
    decisions?: Array<{
      suggestion: string;
      decision: 'accept' | 'reject';
      operationId: string;
    }>;
    instructions?: Array<{
      scope: 'global' | 'document';
      document?: string;
      content: string;
      baseVersion: number;
      operationId: string;
    }>;
  };
  steps: Array<{
    id: string;
    tool: string;
    arguments?: unknown;
    /** Exact JSON arguments used by the raw-Rust wire path; `$var` tokens are substituted lexically. */
    rawArguments?: string;
    expect: ConformanceStepExpectation;
    generatedOperationIds?: boolean;
    description?: string;
  }>;
  state?: ConformanceStateCheck[];
}
export interface ConformanceFixture {
  schemaVersion: number;
  scenarios: ConformanceScenario[];
}
interface SeedState {
  kernel: ReviewKernel;
  documents: Map<string, string>;
  comments: Map<string, string>;
  suggestions: Map<string, { id: string; document: string }>;
  vars: Record<string, unknown>;
}
type Observation =
  | { kind: 'success'; payload: unknown }
  | { kind: 'error'; error: Record<string, unknown> }
  | { kind: 'schemaError'; tool: string; path: string; reason: string }
  | { kind: 'protocolError'; code: number; message: string }
  | { kind: 'nativeError'; tool: string; message: string }
  | { kind: 'missingTool'; tool: string };

export async function loadConformanceFixture(): Promise<ConformanceFixture> {
  const directory = path.join(root, 'apps/cospace-companion/contract/conformance');
  const files = (await readdir(directory)).filter((name) => name.endsWith('.json')).sort();
  const scenarios: ConformanceScenario[] = [];
  for (const file of files) {
    const value: unknown = JSON.parse(await readFile(path.join(directory, file), 'utf8'));
    assert.ok(isRecord(value) && Array.isArray(value.scenarios), `conformance fixture ${file}`);
    scenarios.push(...(value.scenarios as ConformanceScenario[]));
  }
  assert.ok(scenarios.length > 0, 'conformance fixtures must contain scenarios');
  return { schemaVersion: 1, scenarios };
}

/** Build the actual Rust binary so the test can never pass against stale source. */
export function buildCompanionForTests(): void {
  if (process.env.COSPACE_COMPANION_BIN) return;
  const build = spawnSync(
    'cargo',
    ['build', '--locked', '--manifest-path', path.join(root, 'apps/cospace-companion/Cargo.toml')],
    { encoding: 'utf8', cwd: root },
  );
  assert.ifError(build.error);
  assert.equal(build.status, 0, `${build.stdout}\n${build.stderr}`);
}

async function createSeedState(kernel: ReviewKernel): Promise<SeedState> {
  return {
    kernel,
    documents: new Map(),
    comments: new Map(),
    suggestions: new Map(),
    vars: { steps: {} },
  };
}

async function refreshDocumentVariables(state: SeedState): Promise<void> {
  for (const [key, id] of state.documents) {
    const document = await state.kernel.readReviewDocument(id);
    if (!document) continue;
    state.vars[key] = {
      id,
      reference: `space:${encodeURIComponent(id)}`,
      version: document.version,
      revision: document.revision ?? document.version,
      content: document.content,
      title: document.title,
    };
  }
}

async function seedScenario(state: SeedState, scenario: ConformanceScenario): Promise<void> {
  const seed = scenario.seed;
  if (!seed) return;
  for (const folder of seed.folders ?? []) {
    const parentRef = folder.parent ? state.vars[folder.parent] : undefined;
    const parentId =
      isRecord(parentRef) && typeof parentRef.id === 'string' ? parentRef.id : undefined;
    if (folder.parent !== undefined && parentId === undefined) {
      throw new Error(`Missing seed parent folder ${folder.parent}`);
    }
    const tree = await state.kernel.readTree();
    const node = await state.kernel.createFolder({
      name: folder.name,
      ...(parentId ? { parentId } : {}),
      baseTreeRevision: tree.treeRevision,
      operationId: `seed-folder-${folder.key}`,
    });
    state.vars[folder.key] = { id: node.id };
  }
  for (const document of seed.documents ?? []) {
    const content = document.repeat
      ? Array.from({ length: document.repeat.count }, () => document.repeat?.text ?? '').join(
          document.repeat.separator ?? '',
        )
      : document.content;
    assert.equal(typeof content, 'string', `seed document ${document.key} needs content`);
    const created = await state.kernel.createDocument({
      content: content as string,
      operationId: `seed-document-${document.key}`,
    });
    state.documents.set(document.key, created.id);
  }
  await refreshDocumentVariables(state);
  for (const comment of seed.comments ?? []) {
    const docId = state.documents.get(comment.document);
    assert.ok(docId, `missing seed document ${comment.document}`);
    const document = await state.kernel.readReviewDocument(docId);
    assert.ok(document, `missing seed document ${docId}`);
    const created = await state.kernel.createComment({
      docId,
      quote: comment.quote,
      body: comment.body,
      anchor: {
        from: comment.from,
        to: comment.to,
        version: comment.version ?? document.version,
      },
      operationId: comment.operationId ?? `seed-comment-${comment.key}`,
    });
    state.comments.set(comment.key, created.id);
    state.vars[comment.key] = { id: created.id };
  }
  for (const suggestion of seed.suggestions ?? []) {
    const docId = state.documents.get(suggestion.document);
    assert.ok(docId, `missing seed document ${suggestion.document}`);
    const input = {
      docId,
      baseVersion: suggestion.baseVersion,
      from: suggestion.from,
      to: suggestion.to,
      expected: suggestion.expected,
      replacement: suggestion.replacement,
      operationId: suggestion.operationId,
      ...(suggestion.author === undefined ? {} : { author: suggestion.author }),
      ...(suggestion.explanation === undefined ? {} : { explanation: suggestion.explanation }),
    };
    let result;
    if (suggestion.commentKey) {
      const commentId = state.comments.get(suggestion.commentKey);
      assert.ok(commentId, `missing seed comment ${suggestion.commentKey}`);
      result = await state.kernel.proposeWithComment({ ...input, commentId });
    } else {
      result = await state.kernel.propose(input);
    }
    state.suggestions.set(suggestion.key, { id: result.suggestion.id, document: docId });
    state.vars[suggestion.key] = { id: result.suggestion.id, document: suggestion.document };
  }
  for (const decision of seed.decisions ?? []) {
    const target = state.suggestions.get(decision.suggestion);
    assert.ok(target, `missing seed suggestion ${decision.suggestion}`);
    await state.kernel.decide({
      docId: target.document,
      suggestionId: target.id,
      decision: decision.decision,
      operationId: decision.operationId,
    });
  }
  for (const instruction of seed.instructions ?? []) {
    const docId =
      instruction.scope === 'document' && instruction.document
        ? state.documents.get(instruction.document)
        : undefined;
    if (instruction.scope === 'document') assert.ok(docId, 'missing instruction document');
    await state.kernel.saveInstructions({
      scope: instruction.scope,
      ...(docId ? { docId } : {}),
      content: instruction.content,
      baseVersion: instruction.baseVersion,
      operationId: instruction.operationId,
    });
  }
  await refreshDocumentVariables(state);
}

async function resolveValue(value: unknown, state: SeedState): Promise<unknown> {
  if (
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    isRecord(value.$repeat) &&
    typeof value.$repeat.text === 'string' &&
    typeof value.$repeat.count === 'number'
  ) {
    return value.$repeat.text.repeat(value.$repeat.count);
  }
  if (typeof value === 'string' && value.startsWith('$') && !value.startsWith('$$')) {
    const resolved = resolvePath(state.vars, value.slice(1).split('.'));
    if (resolved === undefined) throw new Error(`Unresolved fixture variable ${value}`);
    return clone(resolved);
  }
  if (typeof value === 'string' && value.startsWith('$$')) return value.slice(1);
  if (Array.isArray(value)) {
    return Promise.all(value.map((item) => resolveValue(item, state)));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      await Promise.all(
        Object.entries(value).map(async ([key, item]) => [key, await resolveValue(item, state)]),
      ),
    );
  }
  return value;
}

/**
 * Substitute quoted fixture variables in raw JSON while preserving every other
 * token, including exact `1.0`, `1e0`, and `-0.0` numeric spellings.
 */
function resolveRawArguments(raw: string, state: SeedState): string {
  let result = raw;
  const tokens = raw.match(/"\$[A-Za-z0-9_.]+"/gu) ?? [];
  for (const quotedToken of new Set(tokens)) {
    const token = quotedToken.slice(1, -1);
    const resolved = resolvePath(state.vars, token.slice(1).split('.'));
    if (resolved === undefined) throw new Error(`Unresolved fixture variable ${token}`);
    result = result.replaceAll(quotedToken, JSON.stringify(resolved));
  }
  return result;
}

function parseSchemaError(text: string): { tool: string; path: string; reason: string } | null {
  const match =
    /^Input validation error: Invalid arguments for tool ([^:]+): ([^:]+): ([\s\S]+)$/u.exec(text);
  if (!match) return null;
  return { tool: match[1] ?? '', path: match[2] ?? '', reason: match[3] ?? '' };
}
function protocolError(code: number, message: string): Observation {
  return {
    kind: 'protocolError',
    code,
    message: message.replace(/^MCP error -?\d+: /u, ''),
  };
}
function outcomeFromResult(result: unknown): Observation {
  if (!isRecord(result)) throw new Error('MCP result is not an object');
  const content = Array.isArray(result.content) ? result.content : [];
  const textBlock = content.find(
    (item): item is { type?: unknown; text?: string } =>
      isRecord(item) && typeof item.text === 'string',
  );
  const text = textBlock?.text ?? '';
  if (result.isError === true) {
    const schema = parseSchemaError(text);
    if (schema) return { kind: 'schemaError', ...schema };
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed) && isRecord(parsed.error)) {
        return { kind: 'error', error: parsed.error };
      }
    } catch {
      // Preserve unexpected non-JSON failures below.
    }
    throw new Error(`Unexpected MCP error result: ${text}`);
  }
  return { kind: 'success', payload: JSON.parse(text) };
}

class TsHarness {
  readonly state: SeedState;
  readonly #storage: SqliteReviewStorage;
  readonly #server: ReturnType<typeof createMcpServer>;
  readonly #client: Client;

  private constructor(
    state: SeedState,
    storage: SqliteReviewStorage,
    server: ReturnType<typeof createMcpServer>,
    client: Client,
  ) {
    this.state = state;
    this.#storage = storage;
    this.#server = server;
    this.#client = client;
  }

  static async start(home: string, scenario: ConformanceScenario): Promise<TsHarness> {
    const storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'));
    const kernel = new ReviewKernel(storage, {
      createId: idFactory(),
      now: () => fixedNow,
    });
    const state = await createSeedState(kernel);
    await seedScenario(state, scenario);
    const service = createKernelReviewToolService(kernel);
    const skillCatalog = await SkillCatalog.load(
      memorySkillFiles({ 'cospace-review/SKILL.md': cospaceReviewSkill() }),
    );
    const server = createMcpServer(service, {
      serverVersion: AGENT_CO_SPACE_VERSION,
      skillCatalog,
      sessionIdentity: true,
    });
    const clientInfo = scenario.clientInfo ?? {
      name: 'cospace-conformance',
      version: '1.0.0',
    };
    const client = new Client(clientInfo);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return new TsHarness(state, storage, server, client);
  }

  async call(tool: string, args: unknown): Promise<Observation> {
    try {
      const result = await this.#client.callTool({
        name: tool,
        arguments: isRecord(args) ? args : {},
      });
      return outcomeFromResult(result);
    } catch (error: unknown) {
      if (isRecord(error) && typeof error.code === 'number' && typeof error.message === 'string') {
        return protocolError(error.code, error.message);
      }
      throw error;
    }
  }

  async catalog(): Promise<Record<string, unknown>> {
    return {
      serverInfo: this.#client.getServerVersion(),
      capabilities: this.#client.getServerCapabilities(),
      instructions: this.#client.getInstructions(),
      tools: (await this.#client.listTools()).tools,
    };
  }

  async close(): Promise<void> {
    await this.#client.close().catch(() => {});
    await this.#server.close().catch(() => {});
    this.#storage.close();
  }
}

class RustHarness {
  readonly state: SeedState;
  readonly #storage: SqliteReviewStorage;
  readonly #server: net.Server;
  readonly #child: ChildProcess;
  readonly #reader: { dispose(): void };
  readonly #pending = new Map<
    number,
    {
      resolve: (message: Record<string, unknown>) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  #nextId = 1;
  #stderr = '';
  #initializeResult: Record<string, unknown> = {};

  private constructor(
    state: SeedState,
    storage: SqliteReviewStorage,
    server: net.Server,
    child: ChildProcess,
  ) {
    this.state = state;
    this.#storage = storage;
    this.#server = server;
    this.#child = child;
    this.#reader = lineReader(child.stdout, (line) => this.#onLine(line));
    child.stderr?.on('data', (chunk: Buffer) => {
      this.#stderr = `${this.#stderr}${chunk.toString('utf8')}`;
    });
  }

  #onLine(line: string): void {
    if (!line.trim()) return;
    const message: unknown = JSON.parse(line);
    if (!isRecord(message)) return;
    const id = message.id;
    if (typeof id !== 'number') return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(id);
    pending.resolve(message);
  }

  static async start(home: string, scenario: ConformanceScenario): Promise<RustHarness> {
    const storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'));
    const kernel = new ReviewKernel(storage, {
      createId: idFactory(),
      now: () => fixedNow,
    });
    const state = await createSeedState(kernel);
    await seedScenario(state, scenario);
    const profile = `conf-${process.pid}-${++companionProfileCounter}`;
    const bridgeDirectory = path.join(home, '.cospace-browser-bridge', profile);
    await mkdir(bridgeDirectory, { recursive: true, mode: 0o700 });
    const socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\cospace-browser-${profile}`
        : path.join(bridgeDirectory, 'bridge.sock');
    const server = net.createServer((socket) => {
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk: string) => {
        buffer += chunk;
        let end = buffer.indexOf('\n');
        while (end >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          void handleBridgeLine(kernel, socket, line);
          end = buffer.indexOf('\n');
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
    const child = spawn(companionBinaryPath, ['mcp'], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        COSPACE_BROWSER_PROFILE: profile,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const harness = new RustHarness(state, storage, server, child);
    try {
      const clientInfo = scenario.clientInfo ?? {
        name: 'cospace-conformance',
        version: '1.0.0',
      };
      const initialized = await harness.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo,
      });
      assert.ok(isRecord(initialized.result));
      harness.#initializeResult = initialized.result;
      child.stdin?.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`,
      );
      return harness;
    } catch (error) {
      await harness.close().catch(() => {});
      throw error;
    }
  }

  request(method: string, params: unknown): Promise<Record<string, unknown>> {
    const id = this.#nextId++;
    return this.#sendLine(
      id,
      `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
      method,
    );
  }

  #sendLine(id: number, line: string, method: string): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Rust Companion timed out on ${method}; stderr: ${this.#stderr}`));
      }, 15_000);
      this.#pending.set(id, { resolve, reject, timer });
      this.#child.stdin?.write(line);
    });
  }

  #observe(response: Record<string, unknown>): Observation {
    if (isRecord(response.error)) {
      const code = response.error.code;
      const message = response.error.message;
      if (typeof code === 'number' && typeof message === 'string') {
        return protocolError(code, message);
      }
      throw new Error(`Unexpected JSON-RPC error: ${JSON.stringify(response.error)}`);
    }
    const result = response.result;
    assert.ok(isRecord(result), 'tools/call result object');
    return outcomeFromResult(result);
  }

  async call(tool: string, args: unknown): Promise<Observation> {
    return this.#observe(await this.request('tools/call', { name: tool, arguments: args }));
  }

  /** Send exact JSON numeric tokens without JavaScript `JSON.stringify` rewriting them. */
  async callRaw(tool: string, rawArguments: string): Promise<Observation> {
    const id = this.#nextId++;
    const line = `{"jsonrpc":"2.0","id":${id},"method":"tools/call","params":{"name":${JSON.stringify(tool)},"arguments":${rawArguments}}}\n`;
    return this.#observe(await this.#sendLine(id, line, 'tools/call'));
  }

  async catalog(): Promise<Record<string, unknown>> {
    const listed = await this.request('tools/list', {});
    assert.ok(isRecord(listed.result));
    return {
      serverInfo: this.#initializeResult.serverInfo,
      capabilities: this.#initializeResult.capabilities,
      instructions: this.#initializeResult.instructions,
      tools: listed.result.tools,
    };
  }

  async close(): Promise<void> {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Rust Companion closed'));
    }
    this.#pending.clear();
    this.#child.kill();
    await new Promise<void>((resolve) => {
      if (this.#child.exitCode !== null || this.#child.signalCode !== null) resolve();
      else this.#child.once('exit', () => resolve());
    });
    this.#reader.dispose();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    this.#storage.close();
  }
}

/** Actual DSH native ToolDefinition adapter registered by `adapters/dsh/index.ts`. */
class DshHarness {
  readonly state: SeedState;
  readonly #storage: SqliteReviewStorage;
  readonly #tools: Map<string, { execute: (args: Record<string, unknown>) => Promise<unknown> }>;

  private constructor(
    state: SeedState,
    storage: SqliteReviewStorage,
    tools: Map<string, { execute: (args: Record<string, unknown>) => Promise<unknown> }>,
  ) {
    this.state = state;
    this.#storage = storage;
    this.#tools = tools;
  }

  static async start(home: string, scenario: ConformanceScenario): Promise<DshHarness> {
    const storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'));
    const kernel = new ReviewKernel(storage, {
      createId: idFactory(),
      now: () => fixedNow,
    });
    const state = await createSeedState(kernel);
    await seedScenario(state, scenario);
    const service = createKernelReviewToolService(kernel);
    const specs = createToolSpecs(service);
    const tools = new Map<string, { execute: (args: Record<string, unknown>) => Promise<unknown> }>(
      [...specs].map(([name, spec]) => [name, toToolDefinition(name, spec)]),
    );
    return new DshHarness(state, storage, tools);
  }

  async call(tool: string, args: unknown): Promise<Observation> {
    const definition = this.#tools.get(tool);
    if (!definition) return { kind: 'missingTool', tool };
    try {
      return {
        kind: 'success',
        // DSH native ToolDefinition renders its result as JSON text; compare
        // that wire representation (for example `-0` becomes `0`).
        payload: JSON.parse(JSON.stringify(await definition.execute(isRecord(args) ? args : {}))),
      };
    } catch (error: unknown) {
      if (!(error instanceof Error)) throw error;
      const prefix = 'INVALID_INPUT: ';
      if (error.message.startsWith(prefix)) {
        const schema = parseSchemaError(error.message.slice(prefix.length));
        if (schema) return { kind: 'schemaError', ...schema };
      }
      return { kind: 'nativeError', tool, message: error.message };
    }
  }

  close(): void {
    this.#storage.close();
  }
}

function lineReader(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string) => void,
): { dispose(): void } {
  let buffer = '';
  const decoder = new StringDecoder('utf8');
  const listener = (chunk: Buffer | string) => {
    // Keep multi-byte UTF-8 sequences split across stdout chunks intact.
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let end = buffer.indexOf('\n');
    while (end >= 0) {
      onLine(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      end = buffer.indexOf('\n');
    }
  };
  stream?.on('data', listener);
  return {
    dispose() {
      stream?.removeListener('data', listener);
    },
  };
}

async function handleBridgeLine(
  kernel: ReviewKernel,
  socket: net.Socket,
  line: string,
): Promise<void> {
  let request: unknown;
  try {
    request = JSON.parse(line);
  } catch {
    socket.end();
    return;
  }
  if (!isRecord(request) || typeof request.id !== 'string' || typeof request.method !== 'string') {
    socket.end();
    return;
  }
  const respond = (payload: unknown) => {
    if (!socket.destroyed) socket.end(`${JSON.stringify(payload)}\n`);
  };
  try {
    if (request.method === 'runtime.status' || request.method === 'cospace.runtime_status') {
      respond({ id: request.id, result: { accepted: true } });
      return;
    }
    if (request.method === 'issueReviewPreview') {
      respond({
        id: request.id,
        error: { code: 'METHOD_NOT_FOUND', message: 'Preview unavailable in conformance harness' },
      });
      return;
    }
    const args = unpackKernelArguments(request.args);
    const result = await dispatchKernelBridgeCall(kernel, request.method, args);
    respond({ id: request.id, result });
  } catch (error: unknown) {
    const code = isRecord(error) && typeof error.code === 'string' ? error.code : 'INTERNAL';
    const message = error instanceof Error ? error.message : 'Kernel bridge operation failed';
    respond({ id: request.id, error: { code, message } });
  }
}

const toolsByName = new Map<string, McpToolDefinition>(
  MCP_TOOL_DEFINITIONS.map((definition) => [definition.name, definition]),
);

function normalizeGeneratedOperationIds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeGeneratedOperationIds);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (key === 'operationId' && typeof item === 'string' && /^[0-9A-Za-z]{16}$/u.test(item)) {
        return [key, '<generated-operation-id>'];
      }
      return [key, normalizeGeneratedOperationIds(item)];
    }),
  );
}

function normalizeObservation(
  tool: string,
  observation: Observation,
  generatedOperationIds: boolean,
): Observation {
  if (observation.kind !== 'success') return observation;
  const definition = toolsByName.get(tool);
  assert.ok(definition, `missing contract definition for ${tool}`);
  const parsed = definition.outputSchema.safeParse(observation.payload);
  assert.ok(
    parsed.success,
    `${tool} output does not match the canonical output schema: ${parsed.success ? '' : parsed.error.message}`,
  );
  let payload = clone(observation.payload);
  if (isRecord(payload)) {
    // Host-specific optional links are runtime capabilities, not shared semantics.
    const copy = { ...payload };
    delete copy.reviewUrl;
    delete copy.documentLink;
    payload = copy;
  }
  if (generatedOperationIds) payload = normalizeGeneratedOperationIds(payload);
  return { kind: 'success', payload };
}

/** Opaque cursor bytes are not a cross-runtime interchange promise. */
export function maskOpaqueCursors(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskOpaqueCursors);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === 'nextCursor' && typeof item === 'string'
        ? '<opaque-cursor>'
        : maskOpaqueCursors(item),
    ]),
  );
}

/**
 * DSH native tools may not have a session identity; Kernel fallback `agent` is
 * an allowed host difference from an MCP client's normalized session label.
 */
function normalizeHostAuthorDefaults(value: unknown, sessionAuthor: string | undefined): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeHostAuthorDefaults(item, sessionAuthor));
  }
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (
        key === 'author' &&
        typeof item === 'string' &&
        (item === 'agent' || (sessionAuthor !== undefined && item === sessionAuthor))
      ) {
        return [key, '<host-default-author>'];
      }
      return [key, normalizeHostAuthorDefaults(item, sessionAuthor)];
    }),
  );
}

function matchMatcher(expected: Record<string, unknown>, actual: unknown): boolean {
  switch (expected.$kind) {
    case 'id':
      return typeof actual === 'string' && isCoSpaceId(actual);
    case 'nonEmptyString':
      return typeof actual === 'string' && actual.length > 0;
    case 'string':
      return typeof actual === 'string';
    case 'number':
      return typeof actual === 'number';
    case 'positiveInteger':
      return typeof actual === 'number' && Number.isSafeInteger(actual) && actual > 0;
    case 'array':
      return (
        Array.isArray(actual) &&
        (typeof expected.length !== 'number' || actual.length === expected.length)
      );
    case 'object':
      return isRecord(actual);
    case 'present':
      return actual !== undefined && actual !== null;
    case 'absent':
      return actual === undefined;
    default:
      return false;
  }
}

export function assertPartialMatch(expected: unknown, actual: unknown, location = '$'): void {
  if (isRecord(expected) && '$kind' in expected) {
    assert.ok(
      matchMatcher(expected, actual),
      `${location}: expected ${JSON.stringify(expected)} matcher, received ${JSON.stringify(actual)}`,
    );
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${location}: expected an array`);
    assert.equal(actual.length, expected.length, `${location}: array length differs`);
    expected.forEach((item, index) =>
      assertPartialMatch(item, actual[index], `${location}[${index}]`),
    );
    return;
  }
  if (isRecord(expected)) {
    assert.ok(isRecord(actual), `${location}: expected an object`);
    for (const [key, expectedValue] of Object.entries(expected)) {
      if (isRecord(expectedValue) && expectedValue.$kind === 'absent') {
        assert.equal(key in actual, false, `${location}: field ${key} should be absent`);
        continue;
      }
      assert.ok(key in actual, `${location}: missing field ${key}`);
      assertPartialMatch(expectedValue, actual[key], `${location}.${key}`);
    }
    return;
  }
  assert.deepEqual(actual, expected, `${location}: value differs`);
}

/** Differential equivalence used for every shared MCP fixture step. */
export function assertSameObservable(typescript: unknown, rust: unknown, location: string): void {
  assert.deepEqual(typescript, rust, `${location}: TypeScript and Rust MCP behavior differ`);
}

async function assertExpectation(
  tool: string,
  observation: Observation,
  stepExpectation: ConformanceStepExpectation,
  state: SeedState,
): Promise<void> {
  const expectation = await resolveValue(stepExpectation, state);
  assert.ok(isRecord(expectation), 'fixture expectation must be an object');
  if (expectation.success === true) {
    assert.equal(
      observation.kind,
      'success',
      `${tool} should succeed: ${JSON.stringify(observation)}`,
    );
    if ('equals' in expectation) assertPartialMatch(expectation.equals, observation.payload);
    return;
  }
  assert.notEqual(observation.kind, 'success', `${tool} should fail`);
  if (isRecord(expectation.schemaError)) {
    assert.equal(
      observation.kind,
      'schemaError',
      `${tool} should fail schema validation: ${JSON.stringify(observation)}`,
    );
    assert.equal(observation.kind, 'schemaError');
    assert.equal(observation.tool, tool);
    assert.equal(observation.path, expectation.schemaError.path);
    if (typeof expectation.schemaError.reason === 'string') {
      assert.equal(observation.reason, expectation.schemaError.reason);
    }
    return;
  }
  if (isRecord(expectation.protocolError)) {
    assert.equal(
      observation.kind,
      'protocolError',
      `${tool} should fail at JSON-RPC boundary: ${JSON.stringify(observation)}`,
    );
    assert.equal(observation.code, expectation.protocolError.code);
    if (typeof expectation.protocolError.message === 'string') {
      assert.equal(observation.message, expectation.protocolError.message);
    }
    return;
  }
  assert.equal(
    observation.kind,
    'error',
    `${tool} should return the public error envelope: ${JSON.stringify(observation)}`,
  );
  assert.ok(
    isRecord(expectation.error),
    'failure expectation needs error/schemaError/protocolError',
  );
  assertPartialMatch(expectation.error, observation.error);
}

async function assertDshExpectation(
  tool: string,
  observation: Observation,
  stepExpectation: ConformanceStepExpectation,
  state: SeedState,
  sessionAuthor: string | undefined,
): Promise<void> {
  const expectation = await resolveValue(stepExpectation, state);
  assert.ok(isRecord(expectation), 'fixture expectation must be an object');
  if (expectation.success === true) {
    assert.equal(
      observation.kind,
      'success',
      `DSH ${tool} should succeed: ${JSON.stringify(observation)}`,
    );
    if ('equals' in expectation) {
      assertPartialMatch(
        normalizeHostAuthorDefaults(expectation.equals, sessionAuthor),
        normalizeHostAuthorDefaults(observation.payload, sessionAuthor),
      );
    }
    return;
  }
  assert.notEqual(observation.kind, 'success', `DSH ${tool} should fail`);
  if (isRecord(expectation.schemaError)) {
    assert.equal(
      observation.kind,
      'schemaError',
      `DSH ${tool} should fail schema validation: ${JSON.stringify(observation)}`,
    );
    assert.equal(observation.kind, 'schemaError');
    assert.equal(observation.tool, tool);
    assert.equal(observation.path, expectation.schemaError.path);
    if (typeof expectation.schemaError.reason === 'string') {
      assert.equal(observation.reason, expectation.schemaError.reason);
    }
    return;
  }
  if (isRecord(expectation.protocolError)) {
    // DSH registers only real tools; an absent tool fails before any handler.
    assert.equal(observation.kind, 'missingTool', `DSH ${tool} should not be registered`);
    return;
  }
  assert.equal(
    observation.kind,
    'nativeError',
    `DSH ${tool} should throw its native error message: ${JSON.stringify(observation)}`,
  );
  assert.equal(observation.kind, 'nativeError');
  assert.ok(isRecord(expectation.error), 'failure expectation needs an error envelope');
  const expected = expectation.error;
  assert.equal(typeof expected.code, 'string');
  assert.ok(
    observation.message.startsWith(`${expected.code}: `),
    `DSH ${tool} error code differs: ${observation.message}`,
  );
  const remaining = observation.message.slice(String(expected.code).length + 2);
  if (typeof expected.message === 'string') {
    const prefix = `${expected.message}`;
    assert.ok(
      remaining.startsWith(prefix),
      `DSH ${tool} error message differs: ${observation.message}`,
    );
    if ('details' in expected) {
      const suffix = remaining.slice(prefix.length);
      if (suffix === '') {
        assertPartialMatch(expected.details, {}, `DSH ${tool} empty error details`);
      } else {
        assert.ok(
          suffix.startsWith(': '),
          `DSH ${tool} error suffix differs: ${observation.message}`,
        );
        const details: unknown = JSON.parse(suffix.slice(2));
        assertPartialMatch(expected.details, details, `DSH ${tool} error details`);
      }
    }
  }
}

function resolveVariableishFile(value: unknown, vars: Record<string, unknown>): unknown {
  if (typeof value === 'string' && value.startsWith('$') && !value.startsWith('$$')) {
    const resolved = resolvePath(vars, value.slice(1).split('.'));
    if (resolved === undefined) throw new Error(`Unresolved state variable ${value}`);
    return resolved;
  }
  if (typeof value === 'string' && value.startsWith('$$')) return value.slice(1);
  if (Array.isArray(value)) return value.map((item) => resolveVariableishFile(item, vars));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, resolveVariableishFile(item, vars)]),
    );
  }
  return value;
}

const variableId = (state: SeedState, value: unknown): string => {
  if (typeof value === 'string' && value.startsWith('$')) {
    const resolved = resolvePath(state.vars, value.slice(1).split('.'));
    if (isRecord(resolved) && typeof resolved.id === 'string') return resolved.id;
    if (typeof resolved === 'string') return resolved;
  }
  if (typeof value === 'string') return value;
  throw new Error(`Invalid state target ${String(value)}`);
};

async function assertStateCheck(state: SeedState, check: ConformanceStateCheck): Promise<void> {
  const expected = resolveVariableishFile(check.equals, state.vars);
  let actual: unknown;
  switch (check.kind) {
    case 'document': {
      const document = await state.kernel.readReviewDocument(variableId(state, check.target));
      actual = resolvePath(document, String(check.field ?? '').split('.'));
      break;
    }
    case 'comment': {
      const document = await state.kernel.readReviewDocument(variableId(state, check.document));
      const commentId = variableId(state, check.target);
      const comment = document?.comments.find((item) => item.id === commentId);
      assert.ok(comment, `missing comment ${commentId}`);
      actual = resolvePath(comment, String(check.field ?? '').split('.'));
      break;
    }
    case 'suggestion': {
      const document = await state.kernel.listSuggestions(variableId(state, check.document), 'all');
      const suggestionId = variableId(state, check.target);
      const suggestion = document?.suggestions.find((item) => item.id === suggestionId);
      assert.ok(suggestion, `missing suggestion ${suggestionId}`);
      actual = resolvePath(suggestion, String(check.field ?? '').split('.'));
      break;
    }
    case 'documentCount':
      actual = (await state.kernel.listDocuments()).length;
      break;
    case 'commentCount': {
      const document = await state.kernel.readReviewDocument(variableId(state, check.document));
      actual = document?.comments.length;
      break;
    }
    case 'suggestionCount': {
      const document = await state.kernel.listSuggestions(variableId(state, check.document), 'all');
      actual = document?.suggestions.length;
      break;
    }
    case 'treeRevision':
      actual = (await state.kernel.readTree()).treeRevision;
      break;
    case 'instructions': {
      const instructions = await state.kernel.readInstructions(
        check.scope ?? 'global',
        check.scope === 'document' ? variableId(state, check.document) : undefined,
      );
      actual = resolvePath(instructions, String(check.field ?? 'content').split('.'));
      break;
    }
    default:
      throw new Error(`Unknown state check kind ${String((check as { kind?: unknown }).kind)}`);
  }
  assertPartialMatch(expected, actual, `state:${check.kind}`);
}

async function businessSnapshot(kernel: ReviewKernel): Promise<unknown> {
  const tree = await kernel.readTree();
  const documents = await kernel.listDocuments();
  const reviewed = await Promise.all(
    documents.map(async (document) => await kernel.readReviewDocument(document.id)),
  );
  const suggestionHistory = await Promise.all(
    documents.map(async (document) => await kernel.listSuggestions(document.id, 'all')),
  );
  const instructions = await Promise.all(
    documents.map(async (document) => ({
      documentId: document.id,
      global: await kernel.readInstructions('global'),
      document: await kernel.readInstructions('document', document.id),
    })),
  );
  return { tree, documents: reviewed, suggestionHistory, instructions };
}

export async function runConformanceScenario(scenario: ConformanceScenario): Promise<void> {
  const base = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const [homeTs, homeRust, homeDsh] = await Promise.all([
    mkdtemp(path.join(base, 'c-mcp-ts-')),
    mkdtemp(path.join(base, 'c-mcp-rs-')),
    mkdtemp(path.join(base, 'c-mcp-dsh-')),
  ]);
  let ts: TsHarness | undefined;
  let rust: RustHarness | undefined;
  let dsh: DshHarness | undefined;
  try {
    ts = await TsHarness.start(homeTs, scenario);
    rust = await RustHarness.start(homeRust, scenario);
    dsh = await DshHarness.start(homeDsh, scenario);
    const clientName = scenario.clientInfo?.name ?? 'cospace-conformance';
    const sessionAuthor = normalizeMcpSessionAuthor(clientName);
    const resolveArguments = async (
      step: ConformanceScenario['steps'][number],
      state: SeedState,
    ): Promise<unknown> =>
      step.rawArguments !== undefined
        ? JSON.parse(resolveRawArguments(step.rawArguments, state))
        : await resolveValue(step.arguments, state);
    for (const step of scenario.steps) {
      const argsTs = await resolveArguments(step, ts.state);
      const argsRust = await resolveValue(step.arguments, rust.state);
      const argsDsh = await resolveArguments(step, dsh.state);
      const observationTs = await ts.call(step.tool, argsTs);
      const observationRust =
        step.rawArguments !== undefined
          ? await rust.callRaw(step.tool, resolveRawArguments(step.rawArguments, rust.state))
          : await rust.call(step.tool, argsRust);
      const observationDsh = await dsh.call(step.tool, argsDsh);
      await refreshDocumentVariables(ts.state);
      await refreshDocumentVariables(rust.state);
      await refreshDocumentVariables(dsh.state);
      const normalizedTs = normalizeObservation(
        step.tool,
        observationTs,
        step.generatedOperationIds === true,
      );
      const normalizedRust = normalizeObservation(
        step.tool,
        observationRust,
        step.generatedOperationIds === true,
      );
      const normalizedDsh = normalizeObservation(
        step.tool,
        observationDsh,
        step.generatedOperationIds === true,
      );
      await assertExpectation(step.tool, normalizedTs, step.expect, ts.state);
      await assertExpectation(step.tool, normalizedRust, step.expect, rust.state);
      await assertDshExpectation(step.tool, normalizedDsh, step.expect, dsh.state, sessionAuthor);
      assertSameObservable(
        maskOpaqueCursors(normalizedTs),
        maskOpaqueCursors(normalizedRust),
        `${scenario.id}/${step.id}`,
      );
      if (normalizedDsh.kind === 'success' || normalizedDsh.kind === 'schemaError') {
        assertSameObservable(
          normalizeHostAuthorDefaults(maskOpaqueCursors(normalizedTs), sessionAuthor),
          normalizeHostAuthorDefaults(maskOpaqueCursors(normalizedDsh), sessionAuthor),
          `${scenario.id}/${step.id}/dsh-native`,
        );
      }
      // Each implementation keeps its own raw result and opaque cursor for
      // later fixture steps; only schema-checked normalized copies are compared.
      const ownPayload = (observation: Observation): unknown =>
        observation.kind === 'success' ? clone(observation.payload) : null;
      (ts.state.vars.steps as Record<string, unknown>)[step.id] = ownPayload(observationTs);
      (rust.state.vars.steps as Record<string, unknown>)[step.id] = ownPayload(observationRust);
      (dsh.state.vars.steps as Record<string, unknown>)[step.id] = ownPayload(observationDsh);
      await refreshDocumentVariables(ts.state);
      await refreshDocumentVariables(rust.state);
      await refreshDocumentVariables(dsh.state);
    }
    for (const check of scenario.state ?? []) {
      await assertStateCheck(ts.state, check);
      await assertStateCheck(rust.state, check);
      await assertStateCheck(dsh.state, check);
    }
    const [tsState, rustState, dshState] = await Promise.all([
      businessSnapshot(ts.state.kernel),
      businessSnapshot(rust.state.kernel),
      businessSnapshot(dsh.state.kernel),
    ]);
    assert.deepEqual(tsState, rustState, `${scenario.id}: final business state differs`);
    assert.deepEqual(
      normalizeHostAuthorDefaults(dshState, sessionAuthor),
      normalizeHostAuthorDefaults(tsState, sessionAuthor),
      `${scenario.id}: DSH native final business state differs beyond host default author`,
    );
  } finally {
    await ts?.close().catch(() => {});
    await rust?.close().catch(() => {});
    dsh?.close();
    await rm(homeTs, { recursive: true, force: true });
    await rm(homeRust, { recursive: true, force: true });
    await rm(homeDsh, { recursive: true, force: true });
  }
}

/** Compare the initialized catalog published by the real TS and Rust servers. */
export async function inspectPublishedCatalogs(): Promise<{
  typescript: Record<string, unknown>;
  rust: Record<string, unknown>;
}> {
  const base = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const [homeTs, homeRust] = await Promise.all([
    mkdtemp(path.join(base, 'c-mcp-cat-ts-')),
    mkdtemp(path.join(base, 'c-mcp-cat-rs-')),
  ]);
  const scenario: ConformanceScenario = {
    id: 'catalog',
    clientInfo: { name: 'cospace-conformance', version: '1.0.0' },
    steps: [],
  };
  let ts: TsHarness | undefined;
  let rust: RustHarness | undefined;
  try {
    ts = await TsHarness.start(homeTs, scenario);
    rust = await RustHarness.start(homeRust, scenario);
    const [typescript, rustCatalog] = await Promise.all([ts.catalog(), rust.catalog()]);
    // JSON wire values have no `undefined` properties; normalize both surfaces
    // the same way before comparing them with the committed JSON artifact.
    return {
      typescript: JSON.parse(JSON.stringify(typescript)) as Record<string, unknown>,
      rust: JSON.parse(JSON.stringify(rustCatalog)) as Record<string, unknown>,
    };
  } finally {
    await ts?.close().catch(() => {});
    await rust?.close().catch(() => {});
    await rm(homeTs, { recursive: true, force: true });
    await rm(homeRust, { recursive: true, force: true });
  }
}

const unusedToolService: ReviewToolService = {
  createDocument: async () => {
    throw new Error('unused');
  },
  readDocument: async () => {
    throw new Error('unused');
  },
  readCollaboration: async () => {
    throw new Error('unused');
  },
  getTreeSnapshot: async () => {
    throw new Error('unused');
  },
  listSuggestions: async () => {
    throw new Error('unused');
  },
  propose: async () => {
    throw new Error('unused');
  },
  proposeBatch: async () => {
    throw new Error('unused');
  },
};

/** Query the initialize response of both implementations for each revision. */
export async function inspectProtocolNegotiation(requested: readonly string[]): Promise<{
  typescript: Record<string, string>;
  rust: Record<string, string>;
}> {
  const base = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  const home = await mkdtemp(path.join(base, 'c-mcp-proto-'));
  const skillCatalog = await SkillCatalog.load(
    memorySkillFiles({ 'cospace-review/SKILL.md': cospaceReviewSkill() }),
  );
  const server = createMcpServer(unusedToolService, {
    serverVersion: AGENT_CO_SPACE_VERSION,
    skillCatalog,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await clientTransport.start();
  const responses = new Map<number, (message: unknown) => void>();
  clientTransport.onmessage = (message) => {
    if (!isRecord(message) || !('id' in message) || typeof message.id !== 'number') return;
    responses.get(message.id)?.(message);
  };
  let nextId = 1;
  const send = (method: string, params: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        responses.delete(id);
        reject(new Error(`TypeScript MCP server timed out on ${method}`));
      }, 10_000);
      responses.set(id, (message) => {
        clearTimeout(timer);
        responses.delete(id);
        resolve(message);
      });
      void clientTransport
        .send({ jsonrpc: '2.0', id, method, params } as never)
        .catch((error: unknown) => reject(error));
    });
  const typescript: Record<string, string> = {};
  for (const version of requested) {
    const response = await send('initialize', {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: 'protocol-test', version: '1.0.0' },
    });
    assert.ok(isRecord(response) && isRecord(response.result));
    const negotiated = response.result.protocolVersion;
    assert.equal(typeof negotiated, 'string');
    typescript[version] = negotiated as string;
  }
  await server.close().catch(() => {});
  const scenario: ConformanceScenario = {
    id: 'protocol',
    clientInfo: { name: 'protocol-test', version: '1.0.0' },
    steps: [],
  };
  let rustHarness: RustHarness | undefined;
  try {
    rustHarness = await RustHarness.start(home, scenario);
    const rust: Record<string, string> = {};
    for (const version of requested) {
      const response: Record<string, unknown> = await rustHarness.request('initialize', {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: 'protocol-test', version: '1.0.0' },
      });
      assert.ok(isRecord(response.result));
      const negotiated: unknown = response.result.protocolVersion;
      assert.equal(typeof negotiated, 'string');
      rust[version] = negotiated as string;
    }
    return { typescript, rust };
  } finally {
    await rustHarness?.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
}
