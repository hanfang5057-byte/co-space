import type {
  ReviewDocument,
  ReviewStorage,
  ReviewTree,
  SaveInstructionsInput,
  TreeTransactionScope,
} from '@cospace/review-core';
import {
  IMAGE_ASSET_META_PREFIX,
  imageAssetMetaKey,
  assertTreeRevision,
  assertWritableReviewDocument,
  assertWritableReviewTree,
} from '@cospace/review-core';
import type { ImageAssetStorage, StoredImageAsset } from '@cospace/review-core';
import { estimateBackup, exportBackupChunks, exportBackupText } from './backup-export.ts';
import { restoreBackupParts, restoreBackupText } from './backup-restore.ts';
import {
  assertTreeIntegrity,
  BACKUP_PART_BYTES,
  inspectTreeStores,
  MAX_BACKUP_BYTES,
} from './backup.ts';
import type {
  AssetBackupValidator,
  AssetBackupVerifier,
  BackupEstimate,
  BackupManifest,
} from './backup.ts';
import { fail } from './errors.ts';
import { requestValue } from './idb.ts';
import { expireOperations } from './operations.ts';
import { placementNodes, placementOf, placementOfRow, storedPlacement } from './placements.ts';
import type { DocumentPlacement } from './placements.ts';
import { describeRequest, matchesFingerprint, storedFingerprint } from './fingerprint.ts';
import {
  canonical,
  decodeStoredReviewDocument,
  documentNeedsWrite,
  documentWriteSnapshot,
  isNonNegativeInteger,
  isRecord,
  stored,
  treeNodes,
} from './records.ts';
import type { StoredDocument } from './records.ts';

interface ChangeSet {
  documentsChanged?: { id: string; revision: number | null; deleted?: boolean }[];
  treeRevision?: number;
}

const DB_NAME = 'cospace-review-prototype';
const DB_VERSION = 4;

interface OpenWaiter {
  resolve(db: IDBDatabase): void;
  reject(error: unknown): void;
  timeoutMs: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingOpen {
  readonly factory: IDBFactory;
  readonly request: IDBOpenDBRequest;
  blocked: boolean;
  upgrading: boolean;
  settled: boolean;
  readonly waiters: Set<OpenWaiter>;
}

const pendingOpens = new WeakMap<IDBFactory, PendingOpen>();

function blockedUpgradeError(): Error {
  return Object.assign(
    new Error(
      'Another tab or connection is blocking the CoSpace profile upgrade. Close it and retry.',
    ),
    {
      code: 'CONFLICT',
      faultDomain: 'core',
      details: { reason: 'upgrade_blocked' },
    },
  );
}

function upgradeTimeoutError(): Error {
  return Object.assign(
    new Error('The CoSpace profile upgrade did not start in time. Close other tabs and retry.'),
    {
      code: 'CONFLICT',
      faultDomain: 'core',
      details: { reason: 'upgrade_timeout' },
    },
  );
}

function armOpenWaiter(state: PendingOpen, waiter: OpenWaiter): void {
  if (state.settled || state.upgrading || waiter.timer !== undefined) return;
  waiter.timer = setTimeout(() => {
    waiter.timer = undefined;
    if (state.settled || state.upgrading) return;
    state.waiters.delete(waiter);
    waiter.reject(state.blocked ? blockedUpgradeError() : upgradeTimeoutError());
  }, waiter.timeoutMs);
}

function openDedicatedConnection(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => reject(request.error ?? new Error('IndexedDB open failed'));
  });
}

function finishPendingOpen(state: PendingOpen, error?: unknown): void {
  if (pendingOpens.get(state.factory) === state) pendingOpens.delete(state.factory);
  const waiters = [...state.waiters];
  state.waiters.clear();
  for (const waiter of waiters) {
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer);
      waiter.timer = undefined;
    }
  }
  if (error !== undefined) {
    for (const waiter of waiters) waiter.reject(error);
    return;
  }
  const coordinator = state.request.result;
  if (waiters.length === 0) {
    coordinator.close();
    return;
  }
  coordinator.onversionchange = () => coordinator.close();
  const [first, ...remaining] = waiters;
  first?.resolve(coordinator);
  for (const waiter of remaining)
    void openDedicatedConnection(state.factory).then(waiter.resolve, waiter.reject);
}

function startPendingOpen(factory: IDBFactory): PendingOpen {
  const request = factory.open(DB_NAME, DB_VERSION);
  const state: PendingOpen = {
    factory,
    request,
    blocked: false,
    upgrading: false,
    settled: false,
    waiters: new Set(),
  };
  request.onupgradeneeded = () => {
    state.upgrading = true;
    state.blocked = false;
    // Once the upgrade transaction starts, stop judging old connections: the
    // remaining time belongs to the migration itself.
    for (const waiter of state.waiters) {
      if (waiter.timer !== undefined) {
        clearTimeout(waiter.timer);
        waiter.timer = undefined;
      }
    }
    const value = request.result;
    if (!value.objectStoreNames.contains('documents'))
      value.createObjectStore('documents', { keyPath: 'id' });
    if (!value.objectStoreNames.contains('operations'))
      value.createObjectStore('operations', { keyPath: 'id' });
    if (!value.objectStoreNames.contains('folders'))
      value.createObjectStore('folders', { keyPath: 'id' });
    if (!value.objectStoreNames.contains('meta'))
      value.createObjectStore('meta', { keyPath: 'key' });
    // Version 3: locate a document's retained operations when it is deleted.
    // Rows written before the property existed are simply absent from it.
    const operations = request.transaction?.objectStore('operations');
    if (operations && !operations.indexNames.contains('documentId'))
      operations.createIndex('documentId', 'documentId', { unique: false });
    // Version 4: directory commands read placements instead of every body.
    // Existing rows are projected here, once, under the upgrade transaction.
    if (!value.objectStoreNames.contains('placements')) {
      const placements = value.createObjectStore('placements', { keyPath: 'id' });
      const documents = request.transaction?.objectStore('documents');
      const cursor = documents?.openCursor();
      if (cursor)
        cursor.onsuccess = () => {
          const row = cursor.result;
          if (!row) return;
          const placement = placementOfRow(row.value);
          if (placement) placements.put(placement);
          row.continue();
        };
    }
  };
  request.onblocked = () => {
    if (state.settled || state.upgrading) return;
    state.blocked = true;
  };
  request.onsuccess = () => {
    if (state.settled) return;
    state.settled = true;
    finishPendingOpen(state);
  };
  request.onerror = () => {
    if (state.settled) return;
    state.settled = true;
    finishPendingOpen(state, request.error ?? new Error('IndexedDB open failed'));
  };
  pendingOpens.set(factory, state);
  return state;
}

export class IndexedDbReviewStorage implements ReviewStorage {
  indexedDB: IDBFactory;
  onCommit: (change: ChangeSet) => void;
  /** Ceiling for one profile backup; injectable so tests stay small. */
  backupByteLimit: number;
  /** How long an upgrade may wait for another connection before failing. */
  openTimeoutMs: number;
  validateAsset?: AssetBackupValidator;
  verifyAsset?: AssetBackupVerifier;
  assets: ImageAssetStorage;
  constructor({
    indexedDB = globalThis.indexedDB,
    onCommit = () => {},
    backupByteLimit = MAX_BACKUP_BYTES,
    openTimeoutMs = 2000,
    validateAsset,
    verifyAsset,
  }: {
    indexedDB?: IDBFactory;
    onCommit?: (change: ChangeSet) => void;
    backupByteLimit?: number;
    openTimeoutMs?: number;
    validateAsset?: AssetBackupValidator;
    verifyAsset?: AssetBackupVerifier;
  } = {}) {
    if (!indexedDB) throw new TypeError('IndexedDB is unavailable');
    if (!Number.isSafeInteger(openTimeoutMs) || openTimeoutMs < 0)
      throw new TypeError('openTimeoutMs must be a non-negative integer');
    this.indexedDB = indexedDB;
    this.backupByteLimit = backupByteLimit;
    this.openTimeoutMs = openTimeoutMs;
    this.validateAsset = validateAsset;
    this.verifyAsset = verifyAsset;
    this.onCommit = (change) => {
      try {
        onCommit(change);
      } catch {}
    };
    this.assets = {
      putAsset: (asset) => this.#writeAsset(asset),
      getAsset: (id) => this.#readAsset(id),
      listAssets: () => this.#listAssets(),
      deleteAssets: (ids) => this.#deleteAssets(ids),
    };
  }
  async #open(): Promise<IDBDatabase> {
    let state = pendingOpens.get(this.indexedDB);
    if (!state || state.settled) state = startPendingOpen(this.indexedDB);
    const pending = state;
    return await new Promise<IDBDatabase>((resolve, reject) => {
      const waiter: OpenWaiter = { resolve, reject, timeoutMs: this.openTimeoutMs };
      pending.waiters.add(waiter);
      armOpenWaiter(pending, waiter);
    });
  }

  async #readAsset(id: string): Promise<StoredImageAsset | null> {
    if (!/^[0-9A-Za-z]{16}$/.test(id)) return null;
    const db = await this.#open();
    try {
      const row = await requestValue<{ value?: unknown } | undefined>(
        db.transaction('meta').objectStore('meta').get(imageAssetMetaKey(id)),
      );
      if (row === undefined) return null;
      if (row.value === null || typeof row.value !== 'object' || Array.isArray(row.value))
        throw Object.assign(new Error('Stored image asset is invalid'), {
          code: 'UNSUPPORTED_SCHEMA',
          faultDomain: 'core',
        });
      return row.value as StoredImageAsset;
    } finally {
      db.close();
    }
  }

  async #listAssets(): Promise<StoredImageAsset[]> {
    const db = await this.#open();
    try {
      const rows = await requestValue<Array<{ key?: unknown; value?: unknown }>>(
        db.transaction('meta').objectStore('meta').getAll(),
      );
      return rows
        .filter((row) => typeof row.key === 'string' && row.key.startsWith(IMAGE_ASSET_META_PREFIX))
        .map((row) => {
          if (row.value === null || typeof row.value !== 'object' || Array.isArray(row.value))
            throw Object.assign(new Error('Stored image asset is invalid'), {
              code: 'UNSUPPORTED_SCHEMA',
              faultDomain: 'core',
            });
          return row.value as StoredImageAsset;
        });
    } finally {
      db.close();
    }
  }

  async #writeAsset(asset: StoredImageAsset): Promise<void> {
    const db = await this.#open();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('meta', 'readwrite');
        tx.objectStore('meta').put({ key: imageAssetMetaKey(asset.id), value: asset });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }

  async #deleteAssets(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const db = await this.#open();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('meta', 'readwrite');
        const store = tx.objectStore('meta');
        for (const id of ids) if (/^[0-9A-Za-z]{16}$/.test(id)) store.delete(imageAssetMetaKey(id));
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }
  async readDocument(id: string) {
    const db = await this.#open();
    try {
      const raw: unknown = await requestValue(
        db.transaction('documents').objectStore('documents').get(id),
      );
      return raw === undefined ? null : decodeStoredReviewDocument(raw);
    } finally {
      db.close();
    }
  }
  async listDocuments() {
    const db = await this.#open();
    try {
      return (
        await requestValue<unknown[]>(db.transaction('documents').objectStore('documents').getAll())
      ).map(decodeStoredReviewDocument);
    } finally {
      db.close();
    }
  }
  async readTree(): Promise<ReviewTree> {
    const db = await this.#open();
    try {
      const tx = db.transaction(['documents', 'folders', 'meta']);
      const [rawDocuments, rawFolders, revision] = await Promise.all([
        requestValue<StoredDocument[]>(tx.objectStore('documents').getAll()),
        requestValue<unknown[]>(tx.objectStore('folders').getAll()),
        requestValue<{ key: string; value: number } | undefined>(
          tx.objectStore('meta').get('treeRevision'),
        ),
      ]);
      const snapshot = inspectTreeStores(rawDocuments, rawFolders);
      assertTreeIntegrity(snapshot);
      return {
        documents: snapshot.documents,
        nodes: treeNodes(snapshot.documents, snapshot.folders),
        treeRevision: isNonNegativeInteger(revision?.value) ? revision.value : 0,
      };
    } finally {
      db.close();
    }
  }
  async readInstructions(scope: 'global' | 'document' = 'global', docId?: string) {
    const db = await this.#open();
    const key = scope === 'global' ? 'instructions:global' : `instructions:doc:${docId}`;
    try {
      return (
        (
          await requestValue<{ value: unknown } | undefined>(
            db.transaction('meta').objectStore('meta').get(key),
          )
        )?.value ?? null
      );
    } finally {
      db.close();
    }
  }
  async estimateBackup(): Promise<BackupEstimate> {
    const db = await this.#open();
    try {
      return await estimateBackup(db);
    } finally {
      db.close();
    }
  }
  async exportBackupText(): Promise<string> {
    const db = await this.#open();
    try {
      return await exportBackupText(db, this.backupByteLimit);
    } finally {
      db.close();
    }
  }
  async exportBackupChunks(
    maxPartBytes: number = BACKUP_PART_BYTES,
  ): Promise<{ parts: string[]; manifest: BackupManifest }> {
    const db = await this.#open();
    try {
      return await exportBackupChunks(db, maxPartBytes);
    } finally {
      db.close();
    }
  }
  async restoreBackupText(
    text: string,
  ): Promise<{ documents: number; folders: number; preserved: number }> {
    const db = await this.#open();
    try {
      return await restoreBackupText(
        db,
        text,
        this.backupByteLimit,
        this.validateAsset,
        this.verifyAsset,
      );
    } finally {
      db.close();
    }
  }
  async restoreBackupParts(
    parts: string[],
    manifest?: unknown,
  ): Promise<{ documents: number; folders: number; preserved: number }> {
    const db = await this.#open();
    try {
      return await restoreBackupParts(db, parts, manifest, this.validateAsset, this.verifyAsset);
    } finally {
      db.close();
    }
  }
  /** Count the stored rows this build cannot read, without exposing them. */
  async inspectIntegrity(): Promise<{ documents: number; folders: number; misplaced: number }> {
    const db = await this.#open();
    try {
      const tx = db.transaction(['documents', 'folders']);
      const [rawDocuments, rawFolders] = await Promise.all([
        requestValue<unknown[]>(tx.objectStore('documents').getAll()),
        requestValue<unknown[]>(tx.objectStore('folders').getAll()),
      ]);
      const snapshot = inspectTreeStores(rawDocuments, rawFolders);
      return {
        documents: snapshot.invalidDocuments,
        folders: snapshot.invalidFolders,
        misplaced: snapshot.misplacedDocuments,
      };
    } finally {
      db.close();
    }
  }
  /**
   * Delete the documents this build cannot parse.
   *
   * Only reachable through an explicit user action after a successful export:
   * the alternative is that one unreadable row blocks every directory write
   * forever. Folder problems are left alone; they mean the backup itself is
   * damaged and must not be "repaired" by guessing.
   */
  async discardUnreadableDocuments(): Promise<{ discarded: number }> {
    const db = await this.#open();
    return new Promise((resolve, reject) => {
      // Repair follows the same rule as deleting a document: the document row
      // and the operations that can no longer be replayed leave in one commit.
      // An operation that cannot be attributed to a document stays untouched.
      const tx = db.transaction(['documents', 'meta', 'operations', 'placements'], 'readwrite');
      const documents = tx.objectStore('documents');
      const meta = tx.objectStore('meta');
      const operations = tx.objectStore('operations');
      const placements = tx.objectStore('placements');
      const all = documents.getAll() as IDBRequest<unknown[]>;
      const revisionRow = meta.get('treeRevision') as IDBRequest<
        { key: string; value: number } | undefined
      >;
      let ready = 0;
      let discarded = 0;
      let committed: ChangeSet | null = null;
      let failure: unknown = null;
      const abort = (error: unknown) => {
        failure = error;
        try {
          tx.abort();
        } catch {}
      };
      const apply = () => {
        if (++ready !== 2) return;
        try {
          const unreadable: string[] = [];
          for (const row of all.result)
            if (canonical(row) === null && isRecord(row) && typeof row.id === 'string')
              unreadable.push(row.id);
          if (unreadable.length === 0) return;
          for (const id of unreadable) {
            documents.delete(id);
            placements.delete(id);
          }
          const removed = new Set(unreadable);
          expireOperations(operations, removed, abort);
          const revision = isNonNegativeInteger(revisionRow.result?.value)
            ? revisionRow.result.value
            : 0;
          const nextTreeRevision = revision + 1;
          assertTreeRevision(nextTreeRevision);
          meta.put({ key: 'treeRevision', value: nextTreeRevision });
          discarded = unreadable.length;
          committed = {
            treeRevision: nextTreeRevision,
            documentsChanged: unreadable.map((id) => ({ id, revision: null, deleted: true })),
          };
        } catch (error) {
          abort(error);
        }
      };
      all.onsuccess = apply;
      all.onerror = () => abort(all.error);
      revisionRow.onsuccess = apply;
      revisionRow.onerror = () => abort(revisionRow.error);
      tx.oncomplete = () => {
        db.close();
        if (committed) this.onCommit(committed);
        resolve({ discarded });
      };
      tx.onabort = tx.onerror = () => {
        db.close();
        reject(failure || tx.error || new Error('IndexedDB repair failed'));
      };
    });
  }
  async transactDocument<T>(
    id: string,
    expectedVersion: number | undefined,
    operationId: string | undefined,
    requestPayload: unknown,
    mutate: (document: ReviewDocument) => T,
    outcome?: { replayed: boolean },
  ): Promise<T> {
    const fingerprint = await describeRequest(requestPayload);
    const db = await this.#open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['documents', 'operations', 'placements'], 'readwrite');
      const docs = tx.objectStore('documents'),
        ops = tx.objectStore('operations'),
        placements = tx.objectStore('placements');
      let result: T | undefined,
        failure: unknown = null,
        committed: ChangeSet | null = null;
      const operation = operationId ? ops.get(operationId) : null;
      const docRequest = docs.get(id);
      let ready = 0;
      const apply = () => {
        if (++ready <= (operation ? 1 : 0)) return;
        try {
          if (operation?.result) {
            if (operation.result.expired === true)
              fail(
                'OPERATION_EXPIRED',
                'This operation cannot be replayed because its document was deleted',
              );
            if (!matchesFingerprint(operation.result.fingerprint, fingerprint))
              fail('OPERATION_ID_CONFLICT', 'Operation ID reused with different input');
            if (outcome) outcome.replayed = true;
            result = operation.result.result as T;
            return;
          }
          const raw = docRequest.result;
          if (!raw) return fail('DOCUMENT_NOT_FOUND', 'Document not found');
          const doc = decodeStoredReviewDocument(raw);
          if (
            expectedVersion !== undefined &&
            expectedVersion !== null &&
            doc.revision !== expectedVersion
          )
            fail('VERSION_CONFLICT', 'Document changed');
          result = mutate(doc);
          doc.revision = (doc.revision ?? doc.version) + 1;
          assertWritableReviewDocument(doc);
          docs.put(stored(doc));
          placements.put(placementOf(doc));
          committed = { documentsChanged: [{ id, revision: doc.revision }] };
          if (result && typeof result === 'object' && !Array.isArray(result))
            result = { ...result, revision: doc.revision };
          if (operationId)
            ops.put({
              id: operationId,
              fingerprint: storedFingerprint(fingerprint),
              documentId: id,
              result: result ?? null,
            });
        } catch (error) {
          failure = error;
          try {
            tx.abort();
          } catch {}
        }
      };
      docRequest.onsuccess = apply;
      docRequest.onerror = () => {
        failure = docRequest.error;
        try {
          tx.abort();
        } catch {}
      };
      if (operation) {
        operation.onsuccess = apply;
        operation.onerror = () => {
          failure = operation.error;
          try {
            tx.abort();
          } catch {}
        };
      }
      tx.oncomplete = () => {
        db.close();
        if (committed) this.onCommit(committed);
        resolve(result as T);
      };
      tx.onabort = tx.onerror = () => {
        db.close();
        reject(failure || tx.error || new Error('IndexedDB document transaction failed'));
      };
    });
  }
  async transactTree<T>(
    expectedRevision: number | undefined,
    operationId: string,
    requestPayload: unknown,
    mutate: (tree: ReviewTree) => T,
    scope?: TreeTransactionScope,
  ): Promise<T> {
    const fingerprint = await describeRequest(requestPayload);
    const db = await this.#open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(
        ['documents', 'folders', 'operations', 'meta', 'placements'],
        'readwrite',
      );
      const docs = tx.objectStore('documents'),
        folders = tx.objectStore('folders'),
        ops = tx.objectStore('operations'),
        meta = tx.objectStore('meta'),
        placements = tx.objectStore('placements');
      let result: T | undefined,
        failure: unknown = null,
        committed: ChangeSet | null = null;
      const abort = (error: unknown) => {
        failure = error;
        try {
          tx.abort();
        } catch {}
      };
      const request = operationId ? ops.get(operationId) : null;
      const load = () => {
        try {
          const placementsRequest = placements.getAll() as IDBRequest<unknown[]>;
          placementsRequest.onerror = () => abort(placementsRequest.error);
          placementsRequest.onsuccess = () => {
            try {
              const allPlacements = placementsRequest.result
                .map(storedPlacement)
                .filter((placement): placement is DocumentPlacement => placement !== null);
              const needed = new Set(scope?.documentIds ?? []);
              if (scope?.parents) {
                const parents = new Set(scope.parents.map((parent) => parent ?? null));
                for (const placement of allPlacements)
                  if (placement.invalid !== true && parents.has(placement.parentId))
                    needed.add(placement.id);
              }
              const documentRequests = scope
                ? [...needed].map((id) => docs.get(id))
                : [docs.getAll()];
              const foldersRequest = folders.getAll() as IDBRequest<unknown[]>;
              const revisionRequest = meta.get('treeRevision') as IDBRequest<
                { key: string; value: number } | undefined
              >;
              const countRequest = scope ? docs.count() : null;
              const documentValues: unknown[] = new Array(documentRequests.length);
              let remaining = 2 + documentRequests.length + (countRequest === null ? 0 : 1);
              const finish = () => {
                if (--remaining !== 0) return;
                const folderValues = foldersRequest.result;
                const revision = revisionRequest.result?.value;
                if (scope && countRequest && countRequest.result !== allPlacements.length) {
                  // A row was added or removed outside this build: the placement
                  // cache cannot vouch for the tree, so validate the full store
                  // once and rebuild the cache from it.
                  const fallback = docs.getAll() as IDBRequest<unknown[]>;
                  fallback.onerror = () => abort(fallback.error);
                  fallback.onsuccess = () => {
                    try {
                      apply(allPlacements, folderValues, revision, fallback.result, true);
                    } catch (error) {
                      abort(error);
                    }
                  };
                  return;
                }
                apply(
                  allPlacements,
                  folderValues,
                  revision,
                  scope ? documentValues : ((documentValues[0] as unknown[]) ?? []),
                  false,
                );
              };
              foldersRequest.onsuccess = finish;
              foldersRequest.onerror = () => abort(foldersRequest.error);
              revisionRequest.onsuccess = finish;
              revisionRequest.onerror = () => abort(revisionRequest.error);
              if (countRequest) {
                countRequest.onsuccess = finish;
                countRequest.onerror = () => abort(countRequest.error);
              }
              documentRequests.forEach((documentRequest, index) => {
                documentRequest.onsuccess = () => {
                  documentValues[index] = documentRequest.result;
                  finish();
                };
                documentRequest.onerror = () => abort(documentRequest.error);
              });
            } catch (error) {
              abort(error);
            }
          };
        } catch (error) {
          abort(error);
        }
      };
      const apply = (
        allPlacements: DocumentPlacement[],
        folderValues: unknown[],
        storedRevision: unknown,
        documentValues: unknown[],
        full: boolean,
      ) => {
        try {
          if (storedRevision !== undefined && !isNonNegativeInteger(storedRevision))
            fail('UNSUPPORTED_SCHEMA', 'The stored tree revision is invalid.');
          const revision = storedRevision ?? 0;
          // An omitted revision means "no precondition", matching the SQLite
          // backend and the optional port signature.
          if (expectedRevision !== undefined && expectedRevision !== revision)
            fail('TREE_CONFLICT', 'Tree changed; refresh and retry');
          if (!full && allPlacements.some((placement) => placement.invalid === true))
            fail(
              'UNSUPPORTED_SCHEMA',
              'Some stored records cannot be read, so the change was not applied.',
            );
          const snapshot = inspectTreeStores(documentValues, folderValues);
          assertTreeIntegrity(snapshot);
          const documents = snapshot.documents;
          const oldPlacements = new Map(
            allPlacements.map((placement) => [placement.id, placement]),
          );
          const oldSnapshots = new Map(
            documents.map((document) => [document.id, documentWriteSnapshot(document)]),
          );
          const oldFolders = new Map(snapshot.folders.map((item) => [item.id, item]));
          const tree: ReviewTree = {
            documents,
            nodes: full
              ? treeNodes(documents, snapshot.folders)
              : placementNodes(allPlacements, snapshot.folders),
            treeRevision: revision,
          };
          result = mutate(tree);
          tree.treeRevision += 1;
          assertWritableReviewTree(tree, {
            completeDocuments: scope === undefined || full,
          });
          const next = new Map(tree.documents.map((item) => [item.id, item]));
          const nextNodes = new Map(
            tree.nodes.flatMap((node) =>
              node.kind === 'document' ? [[node.documentId, node] as const] : [],
            ),
          );
          const added = new Set([...nextNodes.keys()].filter((id) => !oldPlacements.has(id)));
          const removed = new Set([...oldPlacements.keys()].filter((id) => !nextNodes.has(id)));
          for (const id of removed) {
            docs.delete(id);
            placements.delete(id);
          }
          for (const [id, document] of next) {
            const prior = oldSnapshots.get(id);
            const node = nextNodes.get(id);
            const placement = oldPlacements.get(id);
            const moved =
              node !== undefined &&
              (!placement ||
                placement.parentId !== (node.parentId || null) ||
                placement.sortOrder !== (node.sortOrder || 0));
            if (prior && !moved && !documentNeedsWrite(document, prior)) continue;
            docs.put(stored(document));
            placements.put(placementOf(document));
          }
          for (const node of tree.nodes) {
            if (node.kind !== 'folder') continue;
            const prior = oldFolders.get(node.id);
            oldFolders.delete(node.id);
            if (
              !prior ||
              prior.name !== node.name ||
              prior.parentId !== (node.parentId || null) ||
              prior.sortOrder !== (node.sortOrder || 0) ||
              prior.createdAt !== node.createdAt ||
              prior.updatedAt !== node.updatedAt
            )
              folders.put({
                id: node.id,
                name: node.name,
                parentId: node.parentId,
                sortOrder: node.sortOrder,
                createdAt: node.createdAt,
                updatedAt: node.updatedAt,
              });
          }
          for (const id of oldFolders.keys()) folders.delete(id);
          meta.put({ key: 'treeRevision', value: tree.treeRevision });
          if (result && typeof result === 'object' && !Array.isArray(result))
            result = { ...result, treeRevision: tree.treeRevision };
          // Remember which document a create produced so deleting it can drop the
          // retained payload. Folder results are not in `next` and stay out.
          const resultId =
            result && typeof result === 'object' && !Array.isArray(result)
              ? (result as { id?: unknown }).id
              : undefined;
          const documentId =
            typeof resultId === 'string' && added.has(resultId) ? resultId : undefined;
          if (operationId)
            ops.put({
              id: operationId,
              fingerprint: storedFingerprint(fingerprint),
              ...(documentId === undefined ? {} : { documentId }),
              result: result ?? null,
            });
          for (const id of removed) meta.delete(`instructions:doc:${id}`);
          expireOperations(ops, removed, abort);
          const documentsChanged: NonNullable<ChangeSet['documentsChanged']> = [];
          for (const [id, document] of next)
            if (!oldPlacements.has(id) || oldPlacements.get(id)?.revision !== document.revision)
              documentsChanged.push({ id, revision: document.revision ?? null });
          for (const id of removed) documentsChanged.push({ id, revision: null, deleted: true });
          committed = { treeRevision: tree.treeRevision, documentsChanged };
        } catch (error) {
          abort(error);
        }
      };
      if (request) {
        request.onsuccess = () => {
          try {
            if (request.result) {
              if (request.result.expired === true)
                fail(
                  'OPERATION_EXPIRED',
                  'This operation cannot be replayed because its document was deleted',
                );
              if (!matchesFingerprint(request.result.fingerprint, fingerprint))
                fail('OPERATION_ID_CONFLICT', 'Operation ID reused with different input');
              result = request.result.result as T;
              return;
            }
            load();
          } catch (error) {
            abort(error);
          }
        };
        request.onerror = () => abort(request.error);
      } else {
        load();
      }
      tx.oncomplete = () => {
        db.close();
        if (committed) this.onCommit(committed);
        resolve(result as T);
      };
      tx.onabort = () => {
        db.close();
        reject(failure || tx.error || new Error('IndexedDB tree transaction failed'));
      };
    });
  }
  async transactInstructions<T>(
    input: SaveInstructionsInput,
    requestPayload: unknown,
    mutate: (version: number) => T,
  ): Promise<T> {
    if (input.scope === 'document' && (typeof input.docId !== 'string' || input.docId === ''))
      fail('INVALID_INPUT', 'A document-scoped instruction needs a document ID.');
    const fingerprint = await describeRequest(requestPayload);
    const db = await this.#open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['documents', 'meta', 'operations'], 'readwrite'),
        documents = tx.objectStore('documents'),
        meta = tx.objectStore('meta'),
        ops = tx.objectStore('operations');
      const key =
        input.scope === 'global' ? 'instructions:global' : `instructions:doc:${input.docId}`;
      const current = meta.get(key) as IDBRequest<
          { key: string; value: { version?: number } } | undefined
        >,
        operation = input.operationId ? ops.get(input.operationId) : null,
        document = input.scope === 'document' ? documents.get(String(input.docId)) : null;
      let result: T | undefined,
        failure: unknown = null;
      const requests = [
        current,
        ...(operation ? [operation] : []),
        ...(document ? [document] : []),
      ];
      let ready = 0;
      const apply = () => {
        if (++ready !== requests.length) return;
        try {
          if (operation?.result) {
            if (operation.result.expired === true)
              fail(
                'OPERATION_EXPIRED',
                'This operation cannot be replayed because its document was deleted',
              );
            if (!matchesFingerprint(operation.result.fingerprint, fingerprint))
              fail('OPERATION_ID_CONFLICT', 'Operation ID reused with different input');
            result = operation.result.result;
            return;
          }
          // An instruction for a document that is gone would become an orphan
          // row that no surface can reach. Replays above stay valid so retrying a
          // saved operation after a delete still returns its first result.
          if (document && document.result === undefined)
            fail('DOCUMENT_NOT_FOUND', 'Document not found');
          const prior = current.result?.value;
          result = mutate(prior?.version || 0);
          meta.put({ key, value: result });
          if (input.operationId)
            ops.put({
              id: input.operationId,
              fingerprint: storedFingerprint(fingerprint),
              ...(input.scope === 'document' ? { documentId: String(input.docId) } : {}),
              result: result ?? null,
            });
        } catch (error) {
          failure = error;
          try {
            tx.abort();
          } catch {}
        }
      };
      for (const request of requests) {
        request.onsuccess = apply;
        request.onerror = () => {
          failure = request.error;
          try {
            tx.abort();
          } catch {}
        };
      }
      tx.oncomplete = () => {
        db.close();
        resolve(result as T);
      };
      tx.onabort = tx.onerror = () => {
        db.close();
        reject(failure || tx.error || new Error('IndexedDB instruction transaction failed'));
      };
    });
  }
}
