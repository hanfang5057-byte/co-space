import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  COMMENT_STATUSES,
  REVIEW_STORAGE_CONTRACT,
  SUGGESTION_STATUSES,
  assertReviewStorage,
} from '@cospace/review-core';
import { safeErrorCode, safeFaultDomain } from '@cospace/diagnostics';
import type {
  ReviewDocument,
  ReviewTree,
  ReviewTreeNode,
  ReviewStorage,
  SaveInstructionsInput,
} from '@cospace/review-core';

export type KernelState = ReviewTree & { instructions: Record<string, unknown>; storageVersion: 1 };
export interface LegacyOperation {
  id: string;
  fingerprint: string;
  result: string;
}
interface ChangeSet {
  documentsChanged?: { id: string; revision: number | null; deleted?: boolean }[];
  treeRevision?: number;
}
type Diagnostic = (event: string, fields?: Record<string, unknown>) => void;
const clone = <T>(value: T): T => (value === undefined ? value : structuredClone(value));
const fingerprint = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const suggestionStatuses: ReadonlySet<string> = new Set(SUGGESTION_STATUSES);
const commentStatuses: ReadonlySet<string> = new Set(COMMENT_STATUSES);
const isPersistedDocument = (value: unknown): value is ReviewDocument => {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.content !== 'string' ||
    !isNonNegativeInteger(value.version) ||
    (value.revision !== undefined && !isNonNegativeInteger(value.revision)) ||
    !Array.isArray(value.suggestions) ||
    !Array.isArray(value.comments)
  )
    return false;
  return (
    value.suggestions.every(
      (item) =>
        isRecord(item) &&
        typeof item.id === 'string' &&
        typeof item.status === 'string' &&
        suggestionStatuses.has(item.status) &&
        isNonNegativeInteger(item.baseVersion) &&
        isNonNegativeInteger(item.from) &&
        isNonNegativeInteger(item.to) &&
        item.to >= item.from &&
        typeof item.expected === 'string' &&
        typeof item.replacement === 'string' &&
        isNonNegativeInteger(item.order),
    ) &&
    value.comments.every(
      (item) =>
        isRecord(item) &&
        typeof item.id === 'string' &&
        typeof item.status === 'string' &&
        commentStatuses.has(item.status),
    )
  );
};
const isTreeNode = (value: unknown): value is ReviewTreeNode =>
  (isRecord(value) &&
    typeof value.id === 'string' &&
    value.kind === 'folder' &&
    (typeof value.parentId === 'string' || value.parentId === null) &&
    typeof value.name === 'string' &&
    typeof value.sortOrder === 'number' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string') ||
  (isRecord(value) &&
    typeof value.id === 'string' &&
    value.kind === 'document' &&
    typeof value.documentId === 'string' &&
    (typeof value.parentId === 'string' || value.parentId === null) &&
    typeof value.sortOrder === 'number' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string');
const isKernelState = (value: unknown): value is KernelState =>
  isRecord(value) &&
  value.storageVersion === 1 &&
  Array.isArray(value.documents) &&
  value.documents.every(isPersistedDocument) &&
  Array.isArray(value.nodes) &&
  value.nodes.every(isTreeNode) &&
  isNonNegativeInteger(value.treeRevision) &&
  isRecord(value.instructions);
const legacyInputs = (
  request: { operation?: string; input?: Record<string, unknown> } | null | undefined,
  priorResult: string,
): string[] => {
  const input = request?.input || {};
  switch (request?.operation) {
    case 'createDocument': {
      let priorId: unknown;
      try {
        const parsed: unknown = JSON.parse(priorResult);
        if (parsed !== null && typeof parsed === 'object' && 'id' in parsed) priorId = parsed.id;
      } catch {
        return [];
      }
      const id = typeof input.id === 'string' ? input.id : priorId;
      if (typeof id !== 'string' || typeof input.content !== 'string') return [];
      const candidates = [
        fingerprint({
          action: 'create',
          id,
          content: input.content,
          parentId: input.parentId ?? null,
        }),
        fingerprint({
          action: 'create',
          content: input.content,
          parentId: input.parentId ?? null,
        }),
      ];
      if (input.parentId == null) {
        candidates.push(fingerprint({ action: 'create', id, content: input.content }));
        candidates.push(fingerprint({ action: 'create', content: input.content }));
      }
      return candidates;
    }
    case 'propose':
    case 'proposeWithComment': {
      const agent =
        typeof input.author === 'string' &&
        ['workbuddy', 'claude', 'codex', 'deepseek', 'glm', 'agent'].includes(
          input.author.trim().toLowerCase(),
        )
          ? input.author.trim().toLowerCase()
          : 'agent';
      return [
        fingerprint({
          action: 'propose',
          docId: input.docId,
          baseVersion: input.baseVersion,
          from: input.from,
          to: input.to,
          expected: input.expected,
          replacement: input.replacement,
          author: agent,
          explanation: typeof input.explanation === 'string' ? input.explanation.trim() : '',
        }),
      ];
    }
    case 'decide':
      return [
        fingerprint({
          action: 'decide',
          docId: input.docId,
          suggestionId: input.suggestionId,
          decision: input.decision,
        }),
      ];
    case 'updateContent':
      return [
        fingerprint({
          action: 'edit',
          docId: input.docId,
          baseVersion: input.baseVersion,
          content: input.content,
        }),
      ];
    case 'createFolder':
      return [
        fingerprint({
          action: 'create-folder',
          parentId: input.parentId ?? null,
          name: input.name,
        }),
      ];
    case 'saveInstructions': {
      const key = input.scope === 'global' ? 'global' : `doc:${input.docId}`;
      return [fingerprint({ key, content: input.content, baseVersion: input.baseVersion })];
    }
    default:
      return [];
  }
};

const stateSchema = `CREATE TABLE IF NOT EXISTS review_kernel_state (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS review_kernel_operations (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL, legacy INTEGER NOT NULL DEFAULT 0);`;
const legacyTables = [
  'review_documents',
  'review_suggestions',
  'review_operations',
  'review_changes',
  'space_comments',
  'space_comment_sends',
  'space_comment_completions',
  'space_comment_results',
  'collaboration_instructions',
  'collaboration_operations',
  'space_nodes',
];

function hasLegacyData(db: DatabaseSync) {
  for (const name of legacyTables) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
      continue;
    if (db.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get()) return true;
  }
  return false;
}

/** Initialize the new state from a validated snapshot produced by the dedicated migration script. */
export function initializeReviewKernelState(
  databasePath: string,
  state: KernelState,
  legacyOperations: LegacyOperation[] = [],
) {
  const db = new DatabaseSync(
    databasePath === ':memory:' ? databasePath : path.resolve(databasePath),
    { timeout: 5000 },
  );
  try {
    db.exec(
      `PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL; ${stateSchema}`,
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('SELECT 1 FROM review_kernel_state WHERE id=1').get())
        fail('DATA_LAYOUT_MISMATCH', 'Kernel storage is already initialized');
      db.prepare('INSERT INTO review_kernel_state(id,payload) VALUES(1,?)').run(
        JSON.stringify({ ...state, storageVersion: 1 }),
      );
      const put = db.prepare(
        'INSERT INTO review_kernel_operations(id,fingerprint,result,legacy) VALUES(?,?,?,1)',
      );
      const seen = new Map();
      for (const item of legacyOperations) {
        const previous = seen.get(item.id);
        if (previous) {
          if (previous.fingerprint !== item.fingerprint || previous.result !== item.result)
            fail('DATA_MIGRATION_INVALID', 'Conflicting legacy operation records');
          continue;
        }
        seen.set(item.id, item);
        put.run(item.id, item.fingerprint, item.result);
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  } finally {
    db.close();
  }
}

/** SQLite persistence for the host-neutral ReviewKernel aggregate port. */
export class SqliteReviewStorage implements ReviewStorage {
  db: DatabaseSync;
  diagnostics: Diagnostic;
  onCommit: (change: ChangeSet) => void;
  constructor(
    databasePath: string,
    {
      initialState = null,
      diagnostics = () => {},
      onCommit = () => {},
    }: {
      initialState?: (() => KernelState) | null;
      diagnostics?: Diagnostic;
      onCommit?: (change: ChangeSet) => void;
    } = {},
  ) {
    if (typeof databasePath !== 'string' || !databasePath)
      throw new TypeError('SQLite database path is required');
    this.db = new DatabaseSync(
      databasePath === ':memory:' ? databasePath : path.resolve(databasePath),
      { timeout: 5000 },
    );
    this.diagnostics = (...args) => {
      try {
        diagnostics(...args);
      } catch {}
    };
    this.onCommit = (change) => {
      try {
        onCommit(change);
      } catch {}
    };
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
    const hasStateTable = Boolean(
      this.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_kernel_state'")
        .get(),
    );
    const hasState =
      hasStateTable &&
      Boolean(this.db.prepare('SELECT 1 FROM review_kernel_state WHERE id=1').get());
    if (!hasState && !initialState && hasLegacyData(this.db)) {
      this.db.close();
      fail(
        'DATA_LAYOUT_MIGRATION_REQUIRED',
        'Existing review data requires the dedicated kernel-state migration',
      );
    }
    this.db.exec('PRAGMA journal_mode=WAL;');
    this.db.exec(stateSchema);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.db.prepare('SELECT 1 FROM review_kernel_state WHERE id=1').get()) {
        const state = {
          ...(initialState?.() || { documents: [], nodes: [], treeRevision: 0, instructions: {} }),
          storageVersion: 1,
        };
        this.db
          .prepare('INSERT INTO review_kernel_state(id,payload) VALUES(1,?)')
          .run(JSON.stringify(state));
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      this.db.close();
      throw error;
    }
    assertReviewStorage(this);
  }

  close() {
    this.db.close();
  }

  #state(): KernelState {
    const row = this.db.prepare('SELECT payload FROM review_kernel_state WHERE id=1').get() as
      { payload: string } | undefined;
    if (!row) return fail('UNSUPPORTED_SCHEMA', 'Review state is unavailable');
    try {
      const state: unknown = JSON.parse(row.payload);
      if (!isKernelState(state))
        return fail('UNSUPPORTED_SCHEMA', 'Review state version is unsupported');
      return state;
    } catch {
      return fail('UNSUPPORTED_SCHEMA', 'Review state is invalid');
    }
  }

  #write(state: KernelState) {
    this.db
      .prepare('UPDATE review_kernel_state SET payload=? WHERE id=1')
      .run(JSON.stringify(state));
  }

  #transaction<T>({
    operationId,
    request,
    apply,
  }: {
    operationId?: string;
    request: unknown;
    apply: (state: KernelState) => T;
  }): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const requestFingerprint = fingerprint(request);
      if (operationId) {
        const previous = this.db
          .prepare('SELECT fingerprint,result,legacy FROM review_kernel_operations WHERE id=?')
          .get(operationId) as { fingerprint: string; result: string; legacy: number } | undefined;
        if (previous) {
          if (
            previous.fingerprint !== requestFingerprint &&
            !(
              previous.legacy &&
              legacyInputs(
                request as { operation?: string; input?: Record<string, unknown> },
                previous.result,
              ).includes(previous.fingerprint)
            )
          )
            fail('OPERATION_ID_CONFLICT', 'Operation ID reused with different input');
          const result = JSON.parse(previous.result) as T;
          this.db.exec('COMMIT');
          return result;
        }
      }
      const state = this.#state();
      const result = apply(state);
      this.#write(state);
      if (operationId)
        this.db
          .prepare(
            'INSERT INTO review_kernel_operations(id,fingerprint,result,legacy) VALUES(?,?,?,0)',
          )
          .run(operationId, requestFingerprint, JSON.stringify(result));
      this.db.exec('COMMIT');
      return clone(result);
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      if (safeFaultDomain(error) !== 'core')
        this.diagnostics('database.transaction.failure', {
          level: 'warn',
          outcome: 'failure',
          errorCode: safeErrorCode(error),
          faultDomain: safeFaultDomain(error),
        });
      throw error;
    }
  }

  readDocument(id: string) {
    return clone(this.#state().documents.find((document) => document.id === id) || null);
  }
  listDocuments() {
    return clone(this.#state().documents);
  }
  readTree() {
    const { documents, nodes, treeRevision } = this.#state();
    return clone({ documents, nodes, treeRevision });
  }
  readInstructions(scope: 'global' | 'document' = 'global', docId?: string) {
    return clone(
      this.#state().instructions[scope === 'global' ? 'global' : `doc:${docId}`] || null,
    );
  }

  transactDocument<T>(
    id: string,
    expectedRevision: number | undefined,
    operationId: string | undefined,
    request: unknown,
    mutate: (document: ReviewDocument) => T,
  ): T {
    const before = this.readDocument(id);
    const result = this.#transaction({
      operationId,
      request,
      apply: (state) => {
        const index = state.documents.findIndex((document) => document.id === id);
        if (index < 0) fail('DOCUMENT_NOT_FOUND', 'Document not found');
        const document = state.documents[index];
        if (document === undefined) throw new Error('Document index invariant violated');
        if (
          expectedRevision !== undefined &&
          expectedRevision !== null &&
          document.revision !== expectedRevision
        )
          fail('VERSION_CONFLICT', 'Document changed');
        const result = mutate(document);
        document.revision = (document.revision ?? document.version ?? 0) + 1;
        if (result && typeof result === 'object' && !Array.isArray(result))
          return { ...result, revision: document.revision };
        return result;
      },
    });
    const document = this.readDocument(id);
    if (document && document.revision !== before?.revision)
      this.onCommit({ documentsChanged: [{ id, revision: document.revision ?? null }] });
    return result;
  }

  transactTree<T>(
    expectedRevision: number | undefined,
    operationId: string,
    request: unknown,
    mutate: (state: KernelState) => T,
  ): T {
    const before = this.readTree();
    const result = this.#transaction({
      operationId,
      request,
      apply: (state) => {
        if (expectedRevision !== undefined && expectedRevision !== state.treeRevision)
          fail('TREE_CONFLICT', 'Tree changed; refresh and retry');
        const result = mutate(state);
        state.treeRevision += 1;
        for (const document of state.documents) {
          const node = state.nodes.find(
            (item) => item.kind === 'document' && item.documentId === document.id,
          );
          if (node) {
            document.parentId = node.parentId;
            document.sortOrder = node.sortOrder;
          }
        }
        if (result && typeof result === 'object' && !Array.isArray(result))
          return { ...result, treeRevision: state.treeRevision };
        return result;
      },
    });
    const after = this.readTree();
    const oldDocuments = new Map(before.documents.map((document) => [document.id, document]));
    const newDocuments = new Map(after.documents.map((document) => [document.id, document]));
    const documentsChanged: NonNullable<ChangeSet['documentsChanged']> = [];
    for (const [id, document] of newDocuments)
      if (!oldDocuments.has(id) || oldDocuments.get(id)?.revision !== document.revision)
        documentsChanged.push({ id, revision: document.revision ?? null });
    for (const id of oldDocuments.keys())
      if (!newDocuments.has(id)) documentsChanged.push({ id, revision: null, deleted: true });
    if (after.treeRevision !== before.treeRevision)
      this.onCommit({ treeRevision: after.treeRevision, documentsChanged });
    return result;
  }

  transactInstructions<T>(
    input: SaveInstructionsInput,
    request: unknown,
    mutate: (currentVersion: number) => T,
  ): T {
    return this.#transaction({
      operationId: input.operationId,
      request,
      apply: (state) => {
        const key = input.scope === 'global' ? 'global' : `doc:${input.docId}`;
        const current = state.instructions[key];
        const currentVersion =
          typeof current === 'object' &&
          current !== null &&
          'version' in current &&
          typeof current.version === 'number'
            ? current.version
            : 0;
        const result = mutate(currentVersion);
        state.instructions[key] = result;
        return result;
      },
    });
  }
}

export { REVIEW_STORAGE_CONTRACT };
