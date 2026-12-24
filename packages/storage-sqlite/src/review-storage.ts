import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  decodeStoredImageAsset,
  assertReviewStorage,
  assertWritableReviewDocument,
  assertWritableReviewTree,
  REVIEW_STORAGE_CONTRACT,
} from '@cospace/review-core';
import { safeErrorCode, safeFaultDomain } from '@cospace/diagnostics';
import type {
  ReviewDocument,
  ReviewStorage,
  ReviewTree,
  SaveInstructionsInput,
  TreeTransactionScope,
} from '@cospace/review-core';
import type { ImageAssetStorage, StoredImageAsset } from '@cospace/review-core';
import {
  hasKernelRows,
  installKernelRows,
  readKernelTreeRevision,
  syncKernelInstructions,
  syncKernelNodes,
  syncKernelTree,
} from './kernel-state.ts';
import {
  decodeReviewDocument,
  decodeReviewTreeNode,
  isRecord,
  readPayload,
} from './kernel-records.ts';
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
const expiredOperation = JSON.stringify({ cospaceExpired: true });
const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};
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
  assets!: ImageAssetStorage;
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
    // Upgrade where the data lives before serving any reads or writes.
    if (resolvedPath !== ':memory:' && existsSync(resolvedPath)) {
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
    try {
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
      this.db.exec('PRAGMA journal_mode=WAL;');
      if (!hasKernelRows(this.db)) {
        this.#transaction({
          request: null,
          apply: () => {
            if (hasKernelRows(this.db)) return;
            installKernelRows(
              this.db,
              initialState?.() ?? {
                documents: [],
                nodes: [],
                treeRevision: 0,
                instructions: {},
                storageVersion: 1,
              },
            );
          },
        });
      }
      readKernelTreeRevision(this.db);
      this.db.exec(
        'CREATE TABLE IF NOT EXISTS review_kernel_assets (id TEXT PRIMARY KEY, payload TEXT NOT NULL)',
      );
      this.assets = {
        putAsset: (asset) => this.#writeAsset(asset),
        getAsset: (id) => this.#readAsset(id),
        listAssets: () => this.#listAssets(),
        deleteAssets: (ids) => this.#deleteAssets(ids),
      };
    } catch (error) {
      this.db.close();
      throw error;
    }
    assertReviewStorage(this);
  }

  close() {
    this.db.close();
  }

  #orderedRows(table: 'review_kernel_documents' | 'review_kernel_nodes') {
    return this.db
      .prepare(`SELECT id,position,payload FROM ${table} ORDER BY position`)
      .all()
      .map(({ id, position, payload }) => {
        if (typeof id !== 'string' || typeof position !== 'number' || typeof payload !== 'string')
          return fail('UNSUPPORTED_SCHEMA', 'Stored review record is invalid');
        return { id, position, payload };
      });
  }

  #readAsset(id: string): StoredImageAsset | null {
    if (!/^[0-9A-Za-z]{16}$/.test(id)) return null;
    const row = this.db.prepare('SELECT payload FROM review_kernel_assets WHERE id=?').get(id) as
      { payload?: unknown } | undefined;
    if (!row) return null;
    let parsed: unknown;
    try {
      parsed = typeof row.payload === 'string' ? JSON.parse(row.payload) : null;
    } catch {
      parsed = null;
    }
    const asset = decodeStoredImageAsset(parsed);
    if (!asset) fail('UNSUPPORTED_SCHEMA', 'Stored image asset is invalid');
    return asset;
  }

  #listAssets(): StoredImageAsset[] {
    const rows = this.db
      .prepare('SELECT payload FROM review_kernel_assets ORDER BY id')
      .all() as Array<{ payload?: unknown }>;
    return rows.map((row) => {
      let parsed: unknown;
      try {
        parsed = typeof row.payload === 'string' ? JSON.parse(row.payload) : null;
      } catch {
        parsed = null;
      }
      const asset = decodeStoredImageAsset(parsed);
      return asset ?? fail('UNSUPPORTED_SCHEMA', 'Stored image asset is invalid');
    });
  }

  #writeAsset(asset: StoredImageAsset): void {
    const checked = decodeStoredImageAsset(asset);
    if (!checked) return fail('INVALID_INPUT', 'Image asset data is invalid');
    this.db
      .prepare('INSERT OR REPLACE INTO review_kernel_assets(id,payload) VALUES(?,?)')
      .run(checked.id, JSON.stringify(checked));
  }

  #deleteAssets(ids: string[]): void {
    const statement = this.db.prepare('DELETE FROM review_kernel_assets WHERE id=?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of ids) if (/^[0-9A-Za-z]{16}$/.test(id)) statement.run(id);
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  }

  #document(row: { id: string; payload: unknown }): ReviewDocument {
    const document = readPayload(row.payload, decodeReviewDocument);
    if (document.id !== row.id) fail('UNSUPPORTED_SCHEMA', 'Stored document ID is invalid');
    return document;
  }

  #transaction<T>({
    operationId,
    request,
    apply,
    onReplay,
    documentId,
  }: {
    operationId?: string;
    request: unknown;
    apply: () => T;
    onReplay?: () => void;
    documentId?: string;
  }): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const requestFingerprint = operationId ? fingerprint(request) : undefined;
      if (operationId && requestFingerprint !== undefined) {
        const previous = this.db
          .prepare('SELECT fingerprint,result,legacy FROM review_kernel_operations WHERE id=?')
          .get(operationId) as { fingerprint: string; result: string; legacy: number } | undefined;
        if (previous) {
          if (previous.result === expiredOperation)
            fail(
              'OPERATION_EXPIRED',
              'This operation cannot be replayed because its document was deleted',
            );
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
          const stored: unknown = JSON.parse(previous.result);
          const result = (
            isRecord(stored) && typeof stored.cospaceDocumentId === 'string' ? stored.value : stored
          ) as T;
          this.db.exec('COMMIT');
          return result;
        }
      }
      const result = apply();
      if (operationId && requestFingerprint !== undefined)
        this.db
          .prepare(
            'INSERT INTO review_kernel_operations(id,fingerprint,result,legacy) VALUES(?,?,?,0)',
          )
          // A mutation may legitimately produce no value; storing `null` keeps
          // the replay contract (one JSON document per operation) intact.
          .run(
            operationId,
            requestFingerprint,
            JSON.stringify(
              documentId === undefined
                ? (result ?? null)
                : { cospaceDocumentId: documentId, value: result ?? null },
            ),
          );
      const returned = clone(result);
      this.db.exec('COMMIT');
      return returned;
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

  readDocument(id: string): ReviewDocument | null {
    const row = this.db.prepare('SELECT payload FROM review_kernel_documents WHERE id=?').get(id);
    return row ? this.#document({ id, payload: row.payload }) : null;
  }

  listDocuments(): ReviewDocument[] {
    return this.#orderedRows('review_kernel_documents').map((row) => this.#document(row));
  }

  readTree(): ReviewTree {
    this.db.exec('SAVEPOINT read_review_tree');
    try {
      return {
        documents: this.listDocuments(),
        nodes: this.#orderedRows('review_kernel_nodes').map(({ payload }) =>
          readPayload(payload, decodeReviewTreeNode),
        ),
        treeRevision: readKernelTreeRevision(this.db),
      };
    } finally {
      this.db.exec('RELEASE read_review_tree');
    }
  }

  readInstructions(scope: 'global' | 'document' = 'global', docId?: string): unknown {
    const row = this.db
      .prepare('SELECT payload FROM review_kernel_instructions WHERE scope=?')
      .get(scope === 'global' ? 'global' : `doc:${docId}`);
    return typeof row?.payload === 'string' ? JSON.parse(row.payload) : null;
  }

  transactDocument<T>(
    id: string,
    expectedRevision: number | undefined,
    operationId: string | undefined,
    request: unknown,
    mutate: (document: ReviewDocument) => T,
    outcome?: { replayed: boolean },
  ): T {
    let committed: ChangeSet | null = null;
    const result = this.#transaction({
      operationId,
      request,
      documentId: id,
      ...(outcome ? { onReplay: () => (outcome.replayed = true) } : {}),
      apply: () => {
        const document = this.readDocument(id);
        if (!document) return fail('DOCUMENT_NOT_FOUND', 'Document not found');
        if (
          expectedRevision !== undefined &&
          expectedRevision !== null &&
          document.revision !== expectedRevision
        )
          fail('VERSION_CONFLICT', 'Document changed');
        const result = mutate(document);
        if (document.id !== id) fail('INVALID_INPUT', 'Document ID cannot be changed');
        document.revision = (document.revision ?? document.version ?? 0) + 1;
        assertWritableReviewDocument(document);
        this.db
          .prepare('UPDATE review_kernel_documents SET payload=? WHERE id=?')
          .run(JSON.stringify(document), id);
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
    mutate: (state: ReviewTree) => T,
    scope?: TreeTransactionScope,
  ): T {
    let committed: ChangeSet | null = null;
    const result = this.#transaction({
      operationId,
      request,
      apply: () => {
        const treeRevision = readKernelTreeRevision(this.db);
        if (expectedRevision !== undefined && expectedRevision !== treeRevision)
          fail('TREE_CONFLICT', 'Tree changed; refresh and retry');
        const documentCount = Number(
          this.db.prepare('SELECT COUNT(*) AS count FROM review_kernel_documents').get()?.count ??
            0,
        );
        const nodeRows = this.#orderedRows('review_kernel_nodes');
        const nodeDocumentCount = nodeRows.filter((row) => {
          const node = readPayload(row.payload, decodeReviewTreeNode);
          return node.kind === 'document';
        }).length;
        // A document without a node means a row was added outside this build;
        // read everything once so the check stays fail-closed. Otherwise a
        // command only reads the documents its scope can touch.
        const scoped = scope !== undefined && documentCount === nodeDocumentCount;
        const documents = scoped
          ? this.#scopedDocumentRows(scope, nodeRows)
          : this.#orderedRows('review_kernel_documents');
        const nodes = nodeRows;
        const previousInstructions = new Map<string, string>();
        for (const { scope, payload } of this.db
          .prepare('SELECT scope,payload FROM review_kernel_instructions')
          .iterate()) {
          if (typeof scope !== 'string' || typeof payload !== 'string')
            return fail('UNSUPPORTED_SCHEMA', 'Stored collaboration instructions are invalid');
          previousInstructions.set(scope, payload);
        }
        const state: ReviewTree = {
          documents: documents.map((row) => this.#document(row)),
          nodes: nodes.map(({ payload }) => readPayload(payload, decodeReviewTreeNode)),
          instructions: Object.fromEntries(
            [...previousInstructions].map(([key, value]) => [key, JSON.parse(value)]),
          ),
          treeRevision,
        };
        const previousRevisions = new Map(
          state.documents.map((document) => [document.id, document.revision ?? null]),
        );
        const removed = new Map(state.documents.map((document) => [document.id, document]));
        const result = mutate(state);
        for (const document of state.documents) removed.delete(document.id);
        // Deleting a document must also drop its document-scoped instructions in
        // the same commit; the storage owns this invariant, not the caller.
        const instructions = state.instructions ?? {};
        for (const id of removed.keys()) delete instructions[`doc:${id}`];
        const placements = new Map(
          state.nodes.flatMap((node) =>
            node.kind === 'document' ? [[node.documentId, node] as const] : [],
          ),
        );
        for (const document of state.documents) {
          const node = placements.get(document.id);
          if (node) {
            document.parentId = node.parentId;
            document.sortOrder = node.sortOrder;
          }
        }
        state.treeRevision += 1;
        assertWritableReviewTree(state, { completeDocuments: !scoped });
        if (removed.size) this.#expireDocumentOperations(removed);
        if (scoped) this.#syncScopedTree(state, nodes);
        else syncKernelTree(this.db, state, documents, nodes);
        syncKernelInstructions(this.db, instructions, previousInstructions);
        const documentsChanged: NonNullable<ChangeSet['documentsChanged']> = [];
        for (const document of state.documents) {
          const previous = previousRevisions.get(document.id);
          if (previous === undefined || previous !== (document.revision ?? null))
            documentsChanged.push({ id: document.id, revision: document.revision ?? null });
        }
        for (const id of removed.keys())
          documentsChanged.push({ id, revision: null, deleted: true });
        committed = { treeRevision: state.treeRevision, documentsChanged };
        if (result && typeof result === 'object' && !Array.isArray(result))
          return { ...result, treeRevision: state.treeRevision };
        return result;
      },
    });
    if (committed) this.onCommit(committed);
    return result;
  }

  /** Read only the document rows a directory command can reach. */
  #scopedDocumentRows(
    scope: TreeTransactionScope,
    nodes: readonly { id: string; position: number; payload: string }[],
  ) {
    const wanted = new Set(scope.documentIds ?? []);
    if (scope.parents) {
      const parents = new Set(scope.parents.map((parent) => parent ?? null));
      for (const row of nodes) {
        const node = readPayload(row.payload, decodeReviewTreeNode);
        if (node.kind === 'document' && parents.has(node.parentId ?? null))
          wanted.add(node.documentId);
      }
    }
    const read = this.db.prepare(
      'SELECT id,position,payload FROM review_kernel_documents WHERE id=?',
    );
    const rows: { id: string; position: number; payload: string }[] = [];
    for (const id of wanted) {
      const row = read.get(id) as { id: string; position: number; payload: string } | undefined;
      if (row) rows.push(row);
    }
    return rows.sort((left, right) => left.position - right.position);
  }

  /**
   * Persist a scoped directory change.
   *
   * Every node is written because the tree order is shared; document payloads
   * are written only for rows the command added, removed, or re-parented.
   */
  #syncScopedTree(
    state: ReviewTree,
    nodes: readonly { id: string; position: number; payload: string }[],
  ) {
    const oldNodes = new Map(
      nodes.flatMap((row) => {
        const node = readPayload(row.payload, decodeReviewTreeNode);
        return node.kind === 'document' ? [[node.documentId, node] as const] : [];
      }),
    );
    const newNodes = new Map(
      state.nodes.flatMap((node) =>
        node.kind === 'document' ? [[node.documentId, node] as const] : [],
      ),
    );
    const nextDocuments = new Map(state.documents.map((document) => [document.id, document]));
    const insert = this.db.prepare(
      'INSERT INTO review_kernel_documents(id,position,payload) VALUES(?,?,?)',
    );
    const update = this.db.prepare('UPDATE review_kernel_documents SET payload=? WHERE id=?');
    const remove = this.db.prepare('DELETE FROM review_kernel_documents WHERE id=?');
    let nextPosition =
      Number(
        this.db
          .prepare('SELECT coalesce(max(position)+1,0) AS position FROM review_kernel_documents')
          .get()?.position ?? 0,
      ) || 0;
    for (const id of oldNodes.keys()) if (!newNodes.has(id)) remove.run(id);
    for (const [id, node] of newNodes) {
      const prior = oldNodes.get(id);
      const document = nextDocuments.get(id);
      if (!prior) {
        if (!document) return fail('UNSUPPORTED_SCHEMA', 'A new document could not be read.');
        insert.run(id, nextPosition, JSON.stringify(document));
        nextPosition += 1;
        continue;
      }
      if (prior.parentId === node.parentId && prior.sortOrder === node.sortOrder) continue;
      if (!document) return fail('UNSUPPORTED_SCHEMA', 'A moved document could not be read.');
      update.run(JSON.stringify(document), id);
    }
    syncKernelNodes(this.db, state.treeRevision, state.nodes, nodes);
  }

  #expireDocumentOperations(removed: ReadonlyMap<string, ReviewDocument>) {
    if (removed.size === 0) return;
    // Older results carry document IDs, suggestion IDs, or a send's comment
    // list. Match those known shapes before the document metadata disappears.
    const suggestionIds = new Set(
      [...removed.values()].flatMap((document) => document.suggestions.map(({ id }) => id)),
    );
    const removedId = (id: unknown) => typeof id === 'string' && removed.has(id);
    const decision = (value: unknown) =>
      isRecord(value) &&
      (typeof value.id === 'string' || typeof value.id === 'number') &&
      suggestionIds.has(String(value.id)) &&
      ['accepted', 'rejected', 'conflicted', 'already_decided'].includes(String(value.status));
    const update = this.db.prepare('UPDATE review_kernel_operations SET result=? WHERE id=?');
    // Results written since the kernel format record their document in the
    // envelope, so SQLite can select them by value instead of handing every
    // row to JavaScript.
    const ids = [...removed.keys()];
    const placeholders = ids.map(() => '?').join(',');
    const direct = this.db
      .prepare(
        `SELECT id FROM review_kernel_operations
         WHERE result <> ? AND json_valid(result)
           AND json_extract(result,'$.cospaceDocumentId') IN (${placeholders})`,
      )
      .all(expiredOperation, ...ids);
    for (const { id } of direct) if (typeof id === 'string') update.run(expiredOperation, id);

    // A legacy result has no envelope. Fallback scan: it runs only while such a
    // row exists and its cost is one JSON parse per legacy row, not per operation.
    const legacy = this.db.prepare(
      `SELECT id, result FROM review_kernel_operations
       WHERE result <> ? AND json_valid(result)
         AND json_extract(result,'$.cospaceDocumentId') IS NULL`,
    );
    const expiredIds: string[] = [];
    for (const { id, result } of legacy.iterate(expiredOperation)) {
      if (typeof id !== 'string' || typeof result !== 'string') continue;
      const value: unknown = JSON.parse(result);
      const belongs = isRecord(value)
        ? removedId(value.docId) ||
          (value.deleted !== true && removedId(value.id)) ||
          decision(value) ||
          (Array.isArray(value.comments) &&
            value.comments.some(
              (comment: unknown) => isRecord(comment) && removedId(comment.docId),
            ))
        : Array.isArray(value) && value.some(decision);
      if (belongs) expiredIds.push(id);
    }
    for (const id of expiredIds) update.run(expiredOperation, id);
  }

  transactInstructions<T>(
    input: SaveInstructionsInput,
    request: unknown,
    mutate: (currentVersion: number) => T,
  ): T {
    return this.#transaction({
      operationId: input.operationId,
      request,
      apply: () => {
        if (
          input.scope === 'document' &&
          !this.db
            .prepare('SELECT 1 FROM review_kernel_documents WHERE id=?')
            .get(input.docId ?? '')
        )
          fail('DOCUMENT_NOT_FOUND', 'Document not found');
        const key = input.scope === 'global' ? 'global' : `doc:${input.docId}`;
        const row = this.db
          .prepare('SELECT payload FROM review_kernel_instructions WHERE scope=?')
          .get(key);
        const payload = typeof row?.payload === 'string' ? row.payload : undefined;
        const current: unknown = payload === undefined ? null : JSON.parse(payload);
        const currentVersion =
          typeof current === 'object' &&
          current !== null &&
          'version' in current &&
          typeof current.version === 'number'
            ? current.version
            : 0;
        const result = mutate(currentVersion);
        syncKernelInstructions(
          this.db,
          { [key]: result },
          payload === undefined ? new Map() : new Map([[key, payload]]),
        );
        return result;
      },
    });
  }
}

export { REVIEW_STORAGE_CONTRACT };
