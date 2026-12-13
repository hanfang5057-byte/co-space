import type {
  ReviewDocument,
  ReviewStorage,
  ReviewTree,
  SaveInstructionsInput,
} from '@cospace/review-core';
import {
  assertTreeIntegrity,
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  BACKUP_ENVELOPE_OVERHEAD,
  BACKUP_PART_BYTES,
  BACKUP_STORE_OVERHEAD,
  BACKUP_STORES,
  backupPartName,
  inspectTreeStores,
  MAX_BACKUP_BYTES,
  MAX_CHUNKED_BACKUP_BYTES,
  readBackupManifest,
  recordBytes,
  validateBackup,
} from './backup.ts';
import type { BackupEstimate, BackupManifest, BackupStores } from './backup.ts';
import { fail } from './errors.ts';
import {
  describeRequest,
  digestText,
  matchesFingerprint,
  storedFingerprint,
} from './fingerprint.ts';
import {
  canonical,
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
const DB_VERSION = 3;

/**
 * Compare the parts and their joined archive with the exported manifest.
 *
 * Sizes are checked before digests so a truncated file fails without hashing the
 * rest. Every failure names the part index and never includes file contents.
 * When the runtime cannot compute SHA-256 the verification fails closed instead
 * of accepting a manifest it cannot check.
 */
async function verifyBackupParts(
  parts: readonly string[],
  joined: string,
  manifest: BackupManifest,
): Promise<void> {
  if (parts.length !== manifest.parts)
    fail('BACKUP_INTEGRITY', 'The backup parts do not match the manifest.', {
      expectedParts: manifest.parts,
      actualParts: parts.length,
    });
  const encoder = new TextEncoder();
  let totalBytes = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? '';
    const bytes = encoder.encode(part).byteLength;
    totalBytes += bytes;
    const file = manifest.files[index];
    if (!file || bytes !== file.bytes)
      fail('BACKUP_INTEGRITY', `Backup part ${index + 1} has an unexpected size.`, {
        part: index,
        expectedBytes: file?.bytes ?? null,
        actualBytes: bytes,
      });
    if (file.sha256 === null) continue;
    const digest = await digestText(part);
    if (digest === null)
      fail('BACKUP_INTEGRITY', 'This environment cannot verify the backup checksum.', {
        part: index,
      });
    if (digest !== file.sha256)
      fail('BACKUP_INTEGRITY', `Backup part ${index + 1} does not match its checksum.`, {
        part: index,
      });
  }
  if (totalBytes !== manifest.totalBytes)
    fail('BACKUP_INTEGRITY', 'The backup parts do not add up to the recorded size.', {
      expectedBytes: manifest.totalBytes,
      actualBytes: totalBytes,
    });
  if (manifest.sha256 === null) return;
  const digest = await digestText(joined);
  if (digest === null)
    fail('BACKUP_INTEGRITY', 'This environment cannot verify the backup checksum.');
  if (digest !== manifest.sha256)
    fail('BACKUP_INTEGRITY', 'The joined backup does not match its checksum.');
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Walk one store and add up the bytes its rows contribute to the archive. */
function countStore(store: IDBObjectStore): Promise<{ records: number; bytes: number }> {
  return new Promise((resolve, reject) => {
    let records = 0;
    let bytes = 0;
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) {
        resolve({ records, bytes });
        return;
      }
      records += 1;
      // +1 for the separator JSON.stringify inserts between rows.
      bytes += recordBytes(cursor.value) + 1;
      cursor.continue();
    };
    request.onerror = () => reject(request.error);
  });
}

// IndexedDB v1/v2 kept the request as JSON and lacked the documentId index key.
function operationBelongsTo(row: Record<string, unknown>, removed: ReadonlySet<string>): boolean {
  const removedId = (id: unknown) => typeof id === 'string' && removed.has(id);
  if (typeof row.documentId === 'string') return removedId(row.documentId);
  const result = row.result;
  if (isRecord(result)) {
    // Keep the deletion acknowledgement so retrying a delete can replay it.
    if (result.deleted === true && typeof result.id === 'string') return false;
    if (removedId(result.docId) || removedId(result.id)) return true;
  }
  if (typeof row.fingerprint !== 'string') return false;
  try {
    const request: unknown = JSON.parse(row.fingerprint);
    if (!isRecord(request) || request.operation === 'deleteDocument') return false;
    const inputs = Array.isArray(request.input) ? request.input : [request.input];
    return inputs.some(
      (input: unknown) =>
        isRecord(input) &&
        (request.operation !== 'saveInstructions' || input.scope === 'document') &&
        removedId(input.docId),
    );
  } catch {
    return false;
  }
}

export class IndexedDbReviewStorage implements ReviewStorage {
  indexedDB: IDBFactory;
  onCommit: (change: ChangeSet) => void;
  /** Ceiling for one profile backup; injectable so tests stay small. */
  backupByteLimit: number;
  constructor({
    indexedDB = globalThis.indexedDB,
    onCommit = () => {},
    backupByteLimit = MAX_BACKUP_BYTES,
  }: {
    indexedDB?: IDBFactory;
    onCommit?: (change: ChangeSet) => void;
    backupByteLimit?: number;
  } = {}) {
    if (!indexedDB) throw new TypeError('IndexedDB is unavailable');
    this.indexedDB = indexedDB;
    this.backupByteLimit = backupByteLimit;
    this.onCommit = (change) => {
      try {
        onCommit(change);
      } catch {}
    };
  }
  async #open(): Promise<IDBDatabase> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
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
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.onversionchange = () => db.close();
    return db;
  }
  async readDocument(id: string) {
    const db = await this.#open();
    try {
      return canonical(
        (await requestValue(db.transaction('documents').objectStore('documents').get(id))) || null,
      );
    } finally {
      db.close();
    }
  }
  async listDocuments() {
    const db = await this.#open();
    try {
      return (
        await requestValue<StoredDocument[]>(
          db.transaction('documents').objectStore('documents').getAll(),
        )
      )
        .map(canonical)
        .filter((doc): doc is ReviewDocument => doc !== null);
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
  /**
   * Estimate the archive size without building it.
   *
   * The export path uses this to fail before allocating the whole profile as one
   * string plus one encoded buffer; the numbers are also shown to the user.
   */
  async estimateBackup(): Promise<BackupEstimate> {
    const db = await this.#open();
    try {
      const tx = db.transaction([...BACKUP_STORES], 'readonly');
      const measured = await Promise.all(
        BACKUP_STORES.map((name) => countStore(tx.objectStore(name))),
      );
      const byStore = new Map(BACKUP_STORES.map((name, index) => [name, measured[index]]));
      let bytes = BACKUP_ENVELOPE_OVERHEAD;
      for (const name of BACKUP_STORES) {
        const entry = byStore.get(name);
        bytes += (entry?.bytes ?? 0) + BACKUP_STORE_OVERHEAD;
      }
      const historyBytes = byStore.get('operations')?.bytes ?? 0;
      return {
        bytes,
        documents: byStore.get('documents')?.records ?? 0,
        folders: byStore.get('folders')?.records ?? 0,
        operations: byStore.get('operations')?.records ?? 0,
        historyBytes,
      };
    } finally {
      db.close();
    }
  }
  /** Serialize every store once; callers decide how to bound the result. */
  async #exportText(): Promise<{
    text: string;
    exportedAt: string;
    counts: { documents: number; folders: number; operations: number };
  }> {
    const db = await this.#open();
    try {
      const tx = db.transaction([...BACKUP_STORES], 'readonly');
      const stores = Object.fromEntries(
        await Promise.all(
          BACKUP_STORES.map(async (name) => [
            name,
            await requestValue(tx.objectStore(name).getAll()),
          ]),
        ),
      ) as BackupStores;
      const exportedAt = new Date().toISOString();
      return {
        text: JSON.stringify({
          format: BACKUP_FORMAT,
          formatVersion: BACKUP_FORMAT_VERSION,
          databaseVersion: DB_VERSION,
          exportedAt,
          stores,
        }),
        exportedAt,
        counts: {
          documents: stores.documents.length,
          folders: stores.folders.length,
          operations: stores.operations.length,
        },
      };
    } finally {
      db.close();
    }
  }
  async exportBackupText(): Promise<string> {
    const estimate = await this.estimateBackup();
    if (estimate.bytes > this.backupByteLimit)
      fail('RESULT_TOO_LARGE', 'The browser profile is too large to export as one backup file.', {
        estimatedBytes: estimate.bytes,
        historyBytes: estimate.historyBytes,
      });
    const { text } = await this.#exportText();
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > this.backupByteLimit)
      fail('RESULT_TOO_LARGE', 'The browser profile is too large to export as one backup file.', {
        estimatedBytes: bytes,
      });
    return text;
  }
  /**
   * Export the same archive split into independent text parts.
   *
   * A profile above the single-file ceiling used to have no exit at all. The
   * parts are plain slices of one JSON document, so restoring only has to join
   * them in order; the manifest records sizes and digests for the user and for a
   * future integrity check.
   */
  async exportBackupChunks(
    maxPartBytes: number = BACKUP_PART_BYTES,
  ): Promise<{ parts: string[]; manifest: BackupManifest }> {
    if (!Number.isSafeInteger(maxPartBytes) || maxPartBytes <= 0)
      fail('INVALID_INPUT', 'The backup part size must be a positive integer.');
    const { text: serialized, exportedAt, counts } = await this.#exportText();
    // File.text() strips an initial BOM, so escape any U+FEFF that could
    // become the first character of a part. The decoded JSON is unchanged.
    const text = serialized.replaceAll('\uFEFF', '\\uFEFF');
    const encoded = new TextEncoder().encode(text);
    if (encoded.byteLength > MAX_CHUNKED_BACKUP_BYTES)
      fail('RESULT_TOO_LARGE', 'The browser profile is too large to export at all.', {
        estimatedBytes: encoded.byteLength,
      });
    // Each part is independently encoded as a file. A boundary must therefore
    // fall between UTF-8 code points, including for characters with surrogate pairs.
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const parts: string[] = [];
    for (let offset = 0; offset < encoded.byteLength;) {
      let end = Math.min(offset + maxPartBytes, encoded.byteLength);
      while (end > offset && ((encoded[end] ?? 0) & 0xc0) === 0x80) end -= 1;
      if (end === offset)
        fail('INVALID_INPUT', 'The backup part size cannot fit a UTF-8 character.');
      parts.push(decoder.decode(encoded.subarray(offset, end)));
      offset = end;
    }
    const files = await Promise.all(
      parts.map(async (part, index) => ({
        name: backupPartName(exportedAt, index + 1, parts.length),
        sha256: await digestText(part),
        bytes: new TextEncoder().encode(part).byteLength,
      })),
    );
    return {
      parts,
      manifest: {
        format: BACKUP_FORMAT,
        formatVersion: 2,
        databaseVersion: DB_VERSION,
        exportedAt,
        parts: parts.length,
        totalBytes: encoded.byteLength,
        sha256: await digestText(text),
        ...counts,
        files,
      },
    };
  }
  async restoreBackupText(
    text: string,
  ): Promise<{ documents: number; folders: number; preserved: number }> {
    return this.#restoreWithin(text, this.backupByteLimit);
  }
  /**
   * Restore a backup exported as parts, joined in order.
   *
   * Pass the manifest written beside the parts to verify them before anything
   * is written: the part count, each part's size and SHA-256, the total byte
   * count and the digest of the joined archive are all checked. A part that was
   * edited into still-valid JSON, a missing part or a mismatched digest fails
   * without opening the database. Without a manifest the parts are joined and
   * only the archive structure is validated, which keeps backups exported
   * before the manifest existed restorable.
   */
  async restoreBackupParts(
    parts: string[],
    manifest?: unknown,
  ): Promise<{ documents: number; folders: number; preserved: number }> {
    if (!Array.isArray(parts) || parts.length === 0)
      fail('INVALID_INPUT', 'No backup parts were provided.');
    if (parts.some((part) => typeof part !== 'string'))
      fail('INVALID_INPUT', 'A backup part is not text.');
    const joined = parts.join('');
    if (manifest !== undefined) {
      const parsed = readBackupManifest(manifest);
      if (!parsed) fail('INVALID_INPUT', 'The backup manifest is invalid.');
      await verifyBackupParts(parts, joined, parsed);
    }
    return this.#restoreWithin(joined, MAX_CHUNKED_BACKUP_BYTES);
  }
  async #restoreWithin(
    text: string,
    limit: number,
  ): Promise<{ documents: number; folders: number; preserved: number }> {
    if (new TextEncoder().encode(text).byteLength > limit)
      fail('LIMIT_EXCEEDED', 'The backup file is too large.');
    let backup: unknown;
    try {
      backup = JSON.parse(text);
    } catch {
      fail('INVALID_INPUT', 'The backup file is not valid JSON.');
    }
    const { stores, preserved } = validateBackup(backup, DB_VERSION);
    const db = await this.#open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([...BACKUP_STORES], 'readwrite');
      const counts: number[] = [];
      let remaining = BACKUP_STORES.length;
      let failure: unknown = null;
      const abort = (error: unknown) => {
        failure = error;
        try {
          tx.abort();
        } catch {}
      };
      for (const name of BACKUP_STORES) {
        const request = tx.objectStore(name).count();
        request.onsuccess = () => {
          counts.push(request.result);
          if (--remaining !== 0) return;
          if (counts.some((count) => count !== 0)) {
            abort(
              Object.assign(new Error('Restore requires an empty CoSpace browser profile.'), {
                code: 'ALREADY_EXISTS',
                faultDomain: 'core',
              }),
            );
            return;
          }
          try {
            for (const storeName of BACKUP_STORES) {
              const store = tx.objectStore(storeName);
              for (const record of stores[storeName]) store.add(record);
            }
          } catch (error) {
            abort(error);
          }
        };
        request.onerror = () => abort(request.error);
      }
      tx.oncomplete = () => {
        db.close();
        resolve({ documents: stores.documents.length, folders: stores.folders.length, preserved });
      };
      tx.onabort = tx.onerror = () => {
        db.close();
        reject(failure || tx.error || new Error('IndexedDB backup restore failed'));
      };
    });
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
      const tx = db.transaction(['documents', 'meta'], 'readwrite');
      const documents = tx.objectStore('documents');
      const meta = tx.objectStore('meta');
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
          for (const id of unreadable) documents.delete(id);
          const revision = isNonNegativeInteger(revisionRow.result?.value)
            ? revisionRow.result.value
            : 0;
          meta.put({ key: 'treeRevision', value: revision + 1 });
          discarded = unreadable.length;
          committed = {
            treeRevision: revision + 1,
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
      const tx = db.transaction(['documents', 'operations'], 'readwrite');
      const docs = tx.objectStore('documents'),
        ops = tx.objectStore('operations');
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
          const doc = canonical(raw);
          if (!doc) return fail('UNSUPPORTED_SCHEMA', 'Stored document is invalid');
          if (
            expectedVersion !== undefined &&
            expectedVersion !== null &&
            doc.revision !== expectedVersion
          )
            fail('VERSION_CONFLICT', 'Document changed');
          result = mutate(doc);
          doc.revision = (doc.revision ?? doc.version) + 1;
          docs.put(stored(doc));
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
  ): Promise<T> {
    const fingerprint = await describeRequest(requestPayload);
    const db = await this.#open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['documents', 'folders', 'operations', 'meta'], 'readwrite');
      const docs = tx.objectStore('documents'),
        folders = tx.objectStore('folders'),
        ops = tx.objectStore('operations'),
        meta = tx.objectStore('meta');
      const dr = docs.getAll() as IDBRequest<unknown[]>,
        fr = folders.getAll() as IDBRequest<unknown[]>,
        rr = meta.get('treeRevision') as IDBRequest<{ key: string; value: number } | undefined>,
        op = operationId ? ops.get(operationId) : null;
      let count = 0,
        result: T | undefined,
        failure: unknown = null,
        committed: ChangeSet | null = null;
      const apply = () => {
        if (++count !== (op ? 4 : 3)) return;
        try {
          if (op?.result) {
            if (op.result.expired === true)
              fail(
                'OPERATION_EXPIRED',
                'This operation cannot be replayed because its document was deleted',
              );
            if (!matchesFingerprint(op.result.fingerprint, fingerprint))
              fail('OPERATION_ID_CONFLICT', 'Operation ID reused with different input');
            result = op.result.result as T;
            return;
          }
          const storedRevision = rr.result?.value;
          if (storedRevision !== undefined && !isNonNegativeInteger(storedRevision))
            fail('UNSUPPORTED_SCHEMA', 'The stored tree revision is invalid.');
          const revision = storedRevision ?? 0;
          // An omitted revision means "no precondition", matching the SQLite
          // backend and the optional port signature.
          if (expectedRevision !== undefined && expectedRevision !== revision)
            fail('TREE_CONFLICT', 'Tree changed; refresh and retry');
          const snapshot = inspectTreeStores(dr.result, fr.result);
          assertTreeIntegrity(snapshot);
          const documents = snapshot.documents;
          const oldDocuments = new Map(
            documents.map((item) => [item.id, documentWriteSnapshot(item)]),
          );
          const oldFolders = new Map(snapshot.folders.map((item) => [item.id, item]));
          const tree: ReviewTree = {
            documents,
            nodes: treeNodes(documents, snapshot.folders),
            treeRevision: revision,
          };
          result = mutate(tree);
          const next = new Map(tree.documents.map((item) => [item.id, item]));
          const removed = new Set([...oldDocuments.keys()].filter((id) => !next.has(id)));
          for (const id of removed) docs.delete(id);
          for (const [id, document] of next) {
            const prior = oldDocuments.get(id);
            if (!prior || documentNeedsWrite(document, prior)) docs.put(stored(document));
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
                parentId: node.parentId || null,
                sortOrder: node.sortOrder || 0,
                createdAt: node.createdAt || new Date().toISOString(),
                updatedAt: node.updatedAt || new Date().toISOString(),
              });
          }
          for (const id of oldFolders.keys()) folders.delete(id);
          meta.put({ key: 'treeRevision', value: revision + 1 });
          if (result && typeof result === 'object' && !Array.isArray(result))
            result = { ...result, treeRevision: revision + 1 };
          // Remember which document a create produced so deleting it can drop the
          // retained payload. Folder results are not in `next` and stay out.
          const resultId =
            result && typeof result === 'object' && !Array.isArray(result)
              ? (result as { id?: unknown }).id
              : undefined;
          const documentId =
            typeof resultId === 'string' && next.has(resultId) && !oldDocuments.has(resultId)
              ? resultId
              : undefined;
          if (operationId)
            ops.put({
              id: operationId,
              fingerprint: storedFingerprint(fingerprint),
              ...(documentId === undefined ? {} : { documentId }),
              result: result ?? null,
            });
          for (const id of removed) meta.delete(`instructions:doc:${id}`);
          if (removed.size) {
            const scan = ops.openCursor();
            scan.onsuccess = () => {
              try {
                const cursor = scan.result;
                if (!cursor) return;
                const row: unknown = cursor.value;
                if (isRecord(row) && row.expired !== true && operationBelongsTo(row, removed)) {
                  // Pre-digest fingerprints contain the request, including its
                  // content. Expired IDs never compare fingerprints on replay.
                  cursor.update({
                    id: cursor.primaryKey,
                    fingerprint: typeof row.fingerprint === 'string' ? '' : row.fingerprint,
                    expired: true,
                  });
                }
                cursor.continue();
              } catch (error) {
                failure = error;
                tx.abort();
              }
            };
          }
          const documentsChanged: NonNullable<ChangeSet['documentsChanged']> = [];
          for (const [id, document] of next)
            if (!oldDocuments.has(id) || oldDocuments.get(id)?.revision !== document.revision)
              documentsChanged.push({ id, revision: document.revision ?? null });
          for (const id of removed) documentsChanged.push({ id, revision: null, deleted: true });
          committed = { treeRevision: revision + 1, documentsChanged };
        } catch (error) {
          failure = error;
          try {
            tx.abort();
          } catch {}
        }
      };
      for (const request of [dr, fr, rr, ...(op ? [op] : [])]) {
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
