import { COMMENT_STATUSES, SUGGESTION_STATUSES } from '@cospace/review-core';
import type {
  ReviewDocument,
  ReviewTree,
  ReviewTreeNode,
  FolderNode,
  ReviewStorage,
  SaveInstructionsInput,
} from '@cospace/review-core';
interface ChangeSet {
  documentsChanged?: { id: string; revision: number | null; deleted?: boolean }[];
  treeRevision?: number;
}
type StoredDocument = Omit<ReviewDocument, 'content'> & { body: string; content?: string };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const suggestionStatuses: ReadonlySet<string> = new Set(SUGGESTION_STATUSES);
const commentStatuses: ReadonlySet<string> = new Set(COMMENT_STATUSES);
const isSuggestion = (value: unknown): value is ReviewDocument['suggestions'][number] =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.status === 'string' &&
  suggestionStatuses.has(value.status) &&
  isNonNegativeInteger(value.baseVersion) &&
  isNonNegativeInteger(value.from) &&
  isNonNegativeInteger(value.to) &&
  value.to >= value.from &&
  typeof value.expected === 'string' &&
  typeof value.replacement === 'string' &&
  isNonNegativeInteger(value.order);
const isComment = (value: unknown): value is ReviewDocument['comments'][number] =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.status === 'string' &&
  commentStatuses.has(value.status) &&
  (value.docId === undefined || typeof value.docId === 'string') &&
  (value.body === undefined || typeof value.body === 'string') &&
  (value.text === undefined || typeof value.text === 'string') &&
  (value.quote === undefined || typeof value.quote === 'string') &&
  (value.suggestionIds === undefined ||
    (Array.isArray(value.suggestionIds) &&
      value.suggestionIds.every((id) => typeof id === 'string')));
const DB_NAME = 'cospace-review-prototype';
const DB_VERSION = 2;
const BACKUP_FORMAT = 'cospace-browser-backup';
const BACKUP_FORMAT_VERSION = 1;
const BACKUP_STORES = ['documents', 'folders', 'meta', 'operations'] as const;
const MAX_BACKUP_BYTES = 32 * 1024 * 1024;
const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};
const canonical = (value: unknown): ReviewDocument | null => {
  if (!isRecord(value)) return null;
  const content = typeof value.body === 'string' ? value.body : value.content;
  const version = value.version ?? value.revision;
  const revision = value.revision ?? value.version;
  if (
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    typeof value.title !== 'string' ||
    typeof content !== 'string' ||
    !isNonNegativeInteger(version) ||
    !isNonNegativeInteger(revision) ||
    !Array.isArray(value.comments) ||
    !value.comments.every(isComment) ||
    !Array.isArray(value.suggestions) ||
    !value.suggestions.every(isSuggestion)
  )
    return null;
  if (value.parentId !== undefined && value.parentId !== null && typeof value.parentId !== 'string')
    return null;
  if (value.sortOrder !== undefined && typeof value.sortOrder !== 'number') return null;
  if (
    value.createdAt !== undefined &&
    value.createdAt !== null &&
    typeof value.createdAt !== 'string'
  )
    return null;
  if (
    value.updatedAt !== undefined &&
    value.updatedAt !== null &&
    typeof value.updatedAt !== 'string'
  )
    return null;
  return {
    id: value.id,
    title: value.title,
    content,
    version,
    revision,
    comments: value.comments,
    suggestions: value.suggestions,
    ...(typeof value.parentId === 'string' || value.parentId === null
      ? { parentId: value.parentId }
      : {}),
    ...(typeof value.sortOrder === 'number' ? { sortOrder: value.sortOrder } : {}),
    ...(typeof value.createdAt === 'string' || value.createdAt === null
      ? { createdAt: value.createdAt }
      : {}),
    ...(typeof value.updatedAt === 'string' || value.updatedAt === null
      ? { updatedAt: value.updatedAt }
      : {}),
  };
};
const stored = (doc: ReviewDocument): StoredDocument => {
  const { content, version, ...rest } = doc;
  return { ...rest, body: content, version, revision: doc.revision ?? 0 };
};
const treeNodes = (documents: ReviewDocument[], folders: FolderNode[]): ReviewTreeNode[] =>
  [
    ...folders.map((item) => ({
      ...item,
      kind: 'folder' as const,
      parentId: item.parentId || null,
      sortOrder: item.sortOrder || 0,
    })),
    ...documents.map((item) => ({
      id: `document:${item.id}`,
      kind: 'document' as const,
      documentId: item.id,
      parentId: item.parentId || null,
      sortOrder: item.sortOrder || 0,
      createdAt: item.createdAt || '',
      updatedAt: item.updatedAt || item.createdAt || '',
    })),
  ].sort(
    (a, b) =>
      (a.parentId || '').localeCompare(b.parentId || '') ||
      a.sortOrder - b.sortOrder ||
      a.id.localeCompare(b.id),
  );

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

type BackupStores = Record<(typeof BACKUP_STORES)[number], unknown[]>;

function isJsonValue(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value))
    return value.length <= 1_000_000 && value.every((item) => isJsonValue(item, depth + 1));
  if (!isRecord(value)) return false;
  return Object.entries(value).every(
    ([key, item]) =>
      !['__proto__', 'prototype', 'constructor'].includes(key) && isJsonValue(item, depth + 1),
  );
}

function validateBackup(value: unknown): BackupStores {
  if (
    !isRecord(value) ||
    value.format !== BACKUP_FORMAT ||
    value.formatVersion !== BACKUP_FORMAT_VERSION ||
    value.databaseVersion !== DB_VERSION ||
    !isRecord(value.stores)
  )
    fail('INVALID_INPUT', 'This backup format is not supported.');
  const backupRecord = value as Record<string, unknown>;
  const entries = backupRecord.stores as Record<string, unknown>;
  if (
    Object.keys(entries).length !== BACKUP_STORES.length ||
    BACKUP_STORES.some((name) => !Array.isArray(entries[name]))
  )
    fail('INVALID_INPUT', 'The backup does not contain all required data stores.');
  if (!isJsonValue(entries)) fail('INVALID_INPUT', 'The backup contains invalid data.');

  for (const name of BACKUP_STORES) {
    const records = entries[name] as unknown[];
    if (records.length > 100_000)
      fail('LIMIT_EXCEEDED', `The ${name} data exceeds the backup record limit.`);
    const keys = new Set<string>();
    for (const record of records) {
      if (!isRecord(record)) fail('INVALID_INPUT', `The ${name} data contains an invalid record.`);
      const recordValue = record as Record<string, unknown>;
      const key = name === 'meta' ? recordValue.key : recordValue.id;
      if (typeof key !== 'string' || !key || keys.has(key))
        fail('INVALID_INPUT', `The ${name} data contains an invalid or duplicate record.`);
      keys.add(key as string);
    }
  }

  const folders = new Map<string, string | null>();
  for (const value of entries.folders as unknown[]) {
    if (
      !isRecord(value) ||
      typeof value.name !== 'string' ||
      (value.parentId != null && typeof value.parentId !== 'string') ||
      (value.sortOrder != null && !isNonNegativeInteger(value.sortOrder))
    )
      fail('INVALID_INPUT', 'The backup contains an invalid folder.');
    const folder = value as Record<string, unknown>;
    folders.set(folder.id as string, typeof folder.parentId === 'string' ? folder.parentId : null);
  }
  const folderState = new Map<string, number>();
  for (const [id, parentId] of folders) {
    if (parentId !== null && !folders.has(parentId))
      fail('INVALID_INPUT', 'The backup contains a folder with a missing parent.');
    const path: string[] = [];
    let current: string | null = id;
    while (current !== null && folderState.get(current) !== 2) {
      if (folderState.get(current) === 1)
        fail('INVALID_INPUT', 'The backup contains a folder cycle.');
      folderState.set(current, 1);
      path.push(current);
      current = folders.get(current) || null;
    }
    for (const folderId of path) folderState.set(folderId, 2);
  }
  for (const value of entries.documents as unknown[]) {
    const document = canonical(value);
    if (!document || (document.parentId != null && !folders.has(document.parentId)))
      fail('INVALID_INPUT', 'The backup contains an invalid document.');
  }
  for (const value of entries.operations as unknown[]) {
    if (
      !isRecord(value) ||
      typeof value.fingerprint !== 'string' ||
      !Object.hasOwn(value, 'result')
    )
      fail('INVALID_INPUT', 'The backup contains an invalid operation record.');
  }
  const treeRevision = (entries.meta as unknown[]).find(
    (value) => isRecord(value) && value.key === 'treeRevision',
  );
  if (
    isRecord(treeRevision) &&
    treeRevision.value !== undefined &&
    !isNonNegativeInteger(treeRevision.value)
  )
    fail('INVALID_INPUT', 'The backup contains an invalid tree revision.');
  return entries as BackupStores;
}

export class IndexedDbReviewStorage implements ReviewStorage {
  indexedDB: IDBFactory;
  onCommit: (change: ChangeSet) => void;
  constructor({
    indexedDB = globalThis.indexedDB,
    onCommit = () => {},
  }: { indexedDB?: IDBFactory; onCommit?: (change: ChangeSet) => void } = {}) {
    if (!indexedDB) throw new TypeError('IndexedDB is unavailable');
    this.indexedDB = indexedDB;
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
      const [rawDocuments, folders, revision] = await Promise.all([
        requestValue<StoredDocument[]>(tx.objectStore('documents').getAll()),
        requestValue<FolderNode[]>(tx.objectStore('folders').getAll()),
        requestValue<{ key: string; value: number } | undefined>(
          tx.objectStore('meta').get('treeRevision'),
        ),
      ]);
      const documents = rawDocuments
        .map(canonical)
        .filter((doc): doc is ReviewDocument => doc !== null);
      return {
        documents,
        nodes: treeNodes(documents, folders),
        treeRevision: revision?.value || 0,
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
  async exportBackupText(): Promise<string> {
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
      const text = JSON.stringify({
        format: BACKUP_FORMAT,
        formatVersion: BACKUP_FORMAT_VERSION,
        databaseVersion: DB_VERSION,
        exportedAt: new Date().toISOString(),
        stores,
      });
      if (new TextEncoder().encode(text).byteLength > MAX_BACKUP_BYTES)
        fail('RESULT_TOO_LARGE', 'The browser profile is too large to export as one backup file.');
      return text;
    } finally {
      db.close();
    }
  }
  async restoreBackupText(text: string): Promise<{ documents: number; folders: number }> {
    if (new TextEncoder().encode(text).byteLength > MAX_BACKUP_BYTES)
      fail('LIMIT_EXCEEDED', 'The backup file is too large.');
    let backup: unknown;
    try {
      backup = JSON.parse(text);
    } catch {
      fail('INVALID_INPUT', 'The backup file is not valid JSON.');
    }
    const stores = validateBackup(backup);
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
        resolve({ documents: stores.documents.length, folders: stores.folders.length });
      };
      tx.onabort = tx.onerror = () => {
        db.close();
        reject(failure || tx.error || new Error('IndexedDB backup restore failed'));
      };
    });
  }
  async transactDocument<T>(
    id: string,
    expectedVersion: number | undefined,
    operationId: string | undefined,
    requestPayload: unknown,
    mutate: (document: ReviewDocument) => T,
  ): Promise<T> {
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
            if (operation.result.fingerprint !== JSON.stringify(requestPayload))
              fail('OPERATION_ID_CONFLICT', 'Operation ID reused with different input');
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
            ops.put({ id: operationId, fingerprint: JSON.stringify(requestPayload), result });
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
    const db = await this.#open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['documents', 'folders', 'operations', 'meta'], 'readwrite');
      const docs = tx.objectStore('documents'),
        folders = tx.objectStore('folders'),
        ops = tx.objectStore('operations'),
        meta = tx.objectStore('meta');
      const dr = docs.getAll() as IDBRequest<StoredDocument[]>,
        fr = folders.getAll() as IDBRequest<FolderNode[]>,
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
            if (op.result.fingerprint !== JSON.stringify(requestPayload))
              fail('OPERATION_ID_CONFLICT', 'Operation ID reused with different input');
            result = op.result.result as T;
            return;
          }
          const revision = rr.result?.value || 0;
          if (expectedRevision !== revision)
            fail('TREE_CONFLICT', 'Tree changed; refresh and retry');
          const documents = dr.result
            .map(canonical)
            .filter((item): item is ReviewDocument => item !== null);
          const oldDocuments = new Map(documents.map((item) => [item.id, item]));
          const tree: ReviewTree = {
            documents,
            nodes: treeNodes(documents, fr.result),
            treeRevision: revision,
          };
          result = mutate(tree);
          docs.clear();
          folders.clear();
          for (const document of tree.documents) docs.put(stored(document));
          for (const node of tree.nodes) {
            if (node.kind === 'folder')
              folders.put({
                id: node.id,
                name: node.name,
                parentId: node.parentId || null,
                sortOrder: node.sortOrder || 0,
                createdAt: node.createdAt || new Date().toISOString(),
                updatedAt: node.updatedAt || new Date().toISOString(),
              });
          }
          meta.put({ key: 'treeRevision', value: revision + 1 });
          if (result && typeof result === 'object' && !Array.isArray(result))
            result = { ...result, treeRevision: revision + 1 };
          if (operationId)
            ops.put({ id: operationId, fingerprint: JSON.stringify(requestPayload), result });
          const next = new Map(tree.documents.map((item) => [item.id, item]));
          const documentsChanged: NonNullable<ChangeSet['documentsChanged']> = [];
          for (const [id, document] of next)
            if (!oldDocuments.has(id) || oldDocuments.get(id)?.revision !== document.revision)
              documentsChanged.push({ id, revision: document.revision ?? null });
          for (const id of oldDocuments.keys())
            if (!next.has(id)) documentsChanged.push({ id, revision: null, deleted: true });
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
      tx.onabort = tx.onerror = () => {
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
    const db = await this.#open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(['meta', 'operations'], 'readwrite'),
        meta = tx.objectStore('meta'),
        ops = tx.objectStore('operations');
      const key =
        input.scope === 'global' ? 'instructions:global' : `instructions:doc:${input.docId}`;
      const current = meta.get(key) as IDBRequest<
          { key: string; value: { version?: number } } | undefined
        >,
        operation = input.operationId ? ops.get(input.operationId) : null;
      let result: T | undefined,
        failure: unknown = null,
        ready = 0;
      const apply = () => {
        if (++ready !== (operation ? 2 : 1)) return;
        try {
          if (operation?.result) {
            if (operation.result.fingerprint !== JSON.stringify(requestPayload))
              fail('OPERATION_ID_CONFLICT', 'Operation ID reused with different input');
            result = operation.result.result;
            return;
          }
          const prior = current.result?.value;
          result = mutate(prior?.version || 0);
          meta.put({ key, value: result });
          if (input.operationId)
            ops.put({ id: input.operationId, fingerprint: JSON.stringify(requestPayload), result });
        } catch (error) {
          failure = error;
          try {
            tx.abort();
          } catch {}
        }
      };
      for (const request of [current, ...(operation ? [operation] : [])]) {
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
