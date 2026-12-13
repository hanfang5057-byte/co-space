import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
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
  ReviewTreeNode,
  ReviewStorage,
  SaveInstructionsInput,
} from '@cospace/review-core';
import { stateSchema } from './kernel-state.ts';
import type { KernelState } from './kernel-state.ts';
import { readDataState } from './data-state.ts';
import { upgradeLegacyDatabase } from './kernel-migration.ts';

export type { KernelState, LegacyOperation } from './kernel-state.ts';
export { initializeReviewKernelState } from './kernel-state.ts';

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
    const resolvedPath = databasePath === ':memory:' ? databasePath : path.resolve(databasePath);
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
    // A profile written before the aggregate state existed is converted here,
    // before the reader opens it. Doing it at open (rather than refusing and
    // asking the user to run an offline script) is what keeps an upgrade from
    // turning existing documents into a dead end. The conversion keeps a
    // verified backup and is a no-op once state is present.
    if (resolvedPath !== ':memory:' && !initialState && existsSync(resolvedPath)) {
      const current = readDataState(resolvedPath);
      if (current.needsConversion) {
        const started = performance.now();
        this.diagnostics('database.migration.start', {
          dataLayoutVersion: current.layout,
        });
        try {
          const result = upgradeLegacyDatabase(resolvedPath);
          this.diagnostics('database.migration.complete', {
            outcome: 'success',
            count: result.documents,
            durationMs: Math.round(performance.now() - started),
          });
        } catch (error: unknown) {
          this.diagnostics('database.migration.failure', {
            level: 'warn',
            outcome: 'failure',
            errorCode: safeErrorCode(error),
            faultDomain: safeFaultDomain(error),
          });
          throw error;
        }
      }
    }
    this.db = new DatabaseSync(resolvedPath, { timeout: 5000 });
    this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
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
    onReplay,
  }: {
    operationId?: string;
    request: unknown;
    apply: (state: KernelState) => T;
    onReplay?: () => void;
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
          onReplay?.();
          const result = JSON.parse(previous.result) as T;
          if (isRecord(result) && (result as { cospaceExpired?: unknown }).cospaceExpired === true)
            fail(
              'OPERATION_EXPIRED',
              'This operation cannot be replayed because its document was deleted',
            );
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
          // A mutation may legitimately produce no value; storing `null` keeps
          // the replay contract (one JSON document per operation) intact.
          .run(operationId, requestFingerprint, JSON.stringify(result ?? null));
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
    outcome?: { replayed: boolean },
  ): T {
    // One parse per write: the change set is recorded inside the transaction
    // instead of re-reading the whole state before and after it.
    let committed: ChangeSet | null = null;
    const result = this.#transaction({
      operationId,
      request,
      ...(outcome ? { onReplay: () => (outcome.replayed = true) } : {}),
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
        committed = { documentsChanged: [{ id, revision: document.revision }] };
        if (result && typeof result === 'object' && !Array.isArray(result))
          return { ...result, revision: document.revision };
        return result;
      },
    });
    if (committed) this.onCommit(committed);
    return result;
  }

  transactTree<T>(
    expectedRevision: number | undefined,
    operationId: string,
    request: unknown,
    mutate: (state: KernelState) => T,
  ): T {
    let committed: ChangeSet | null = null;
    const result = this.#transaction({
      operationId,
      request,
      apply: (state) => {
        if (expectedRevision !== undefined && expectedRevision !== state.treeRevision)
          fail('TREE_CONFLICT', 'Tree changed; refresh and retry');
        const previousRevisions = new Map(
          state.documents.map((document) => [document.id, document.revision ?? null]),
        );
        const removed = new Set(state.documents.map((document) => document.id));
        const result = mutate(state);
        for (const document of state.documents) removed.delete(document.id);
        // Deleting a document must also drop its document-scoped instructions in
        // the same commit; the storage owns this invariant, not the caller.
        for (const id of removed) delete state.instructions[`doc:${id}`];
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
        const documentsChanged: NonNullable<ChangeSet['documentsChanged']> = [];
        for (const document of state.documents) {
          const previous = previousRevisions.get(document.id);
          if (previous === undefined || previous !== (document.revision ?? null))
            documentsChanged.push({ id: document.id, revision: document.revision ?? null });
        }
        for (const id of removed) documentsChanged.push({ id, revision: null, deleted: true });
        committed = { treeRevision: state.treeRevision, documentsChanged };
        if (result && typeof result === 'object' && !Array.isArray(result))
          return { ...result, treeRevision: state.treeRevision };
        return result;
      },
    });
    if (committed) this.onCommit(committed);
    return result;
  }

  /**
   * Drop the retained payload of a deleted document's operations.
   *
   * Rows keep their ID and fingerprint but carry a tombstone marker, so a replay
   * reports `OPERATION_EXPIRED` instead of running again. The scan matches the
   * document ID in the recorded results (`id` for document writes, `docId` for
   * instruction saves); rows written before that shape existed are left alone.
   */
  purgeDocumentHistory(docId: string): { purged: number } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const rows = this.db
        .prepare(
          `SELECT id FROM review_kernel_operations
           WHERE json_extract(result, '$.id') = ? OR json_extract(result, '$.docId') = ?`,
        )
        .all(docId, docId) as { id: string }[];
      const update = this.db.prepare('UPDATE review_kernel_operations SET result=? WHERE id=?');
      for (const row of rows) update.run(JSON.stringify({ cospaceExpired: true }), row.id);
      this.db.exec('COMMIT');
      return { purged: rows.length };
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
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
        if (input.scope === 'document' && !state.documents.some((item) => item.id === input.docId))
          fail('DOCUMENT_NOT_FOUND', 'Document not found');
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
