import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { IDBFactory } from 'fake-indexeddb';
import { ReviewKernel } from '../../packages/review-core/index.ts';
import { IndexedDbReviewStorage } from '../../packages/storage-indexeddb/index.ts';
import { SqliteReviewStorage } from '../../packages/storage-sqlite/src/review-storage.ts';

export type BackendName = 'SQLite' | 'IndexedDB';

export interface StorageChange {
  documentsChanged?: { id: string; revision: number | null; deleted?: boolean }[];
  treeRevision?: number;
}

export interface StorageHarness {
  readonly name: BackendName;
  readonly storage: IndexedDbReviewStorage | SqliteReviewStorage;
  readonly kernel: ReviewKernel;
  readonly changes: StorageChange[];
  /** Present for IndexedDB: lets a test inject a raw row. */
  readonly factory: IDBFactory | null;
  /** Present for SQLite: the on-disk database a test can corrupt directly. */
  readonly databasePath: string | null;
  /** Stable JSON snapshot of every store, used to prove a write did nothing. */
  snapshot(): Promise<string>;
  close(): void;
}

const DB_NAME = 'cospace-review-prototype';
const STORES = ['documents', 'folders', 'meta', 'operations', 'placements'] as const;

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function snapshotIndexedDb(factory: IDBFactory): Promise<string> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    const tx = db.transaction([...STORES], 'readonly');
    const rows = await Promise.all(
      STORES.map(async (name) => {
        const all = await requestValue<Record<string, unknown>[]>(tx.objectStore(name).getAll());
        const key = name === 'meta' ? 'key' : 'id';
        return [
          name,
          all.toSorted((left, right) =>
            String(left[key] ?? '').localeCompare(String(right[key] ?? '')),
          ),
        ] as const;
      }),
    );
    return JSON.stringify(Object.fromEntries(rows));
  } finally {
    db.close();
  }
}

function snapshotSqlite(databasePath: string): string {
  const db = new DatabaseSync(databasePath);
  try {
    const layout = db.prepare('SELECT * FROM review_kernel_layout WHERE id=1').get();
    const documents = db.prepare('SELECT * FROM review_kernel_documents ORDER BY position').all();
    const nodes = db.prepare('SELECT * FROM review_kernel_nodes ORDER BY position').all();
    const instructions = db
      .prepare('SELECT * FROM review_kernel_instructions ORDER BY scope')
      .all();
    const operations = db
      .prepare('SELECT id, fingerprint, result, legacy FROM review_kernel_operations ORDER BY id')
      .all();
    return JSON.stringify({ layout, documents, nodes, instructions, operations });
  } finally {
    db.close();
  }
}

export function createHarness(
  name: BackendName,
  options: {
    backupByteLimit?: number;
    validateAsset?: (key: string, value: unknown) => boolean;
    verifyAsset?: (key: string, value: unknown) => boolean | Promise<boolean>;
  } = {},
): {
  harness: StorageHarness;
  dispose(): void;
} {
  const changes: StorageChange[] = [];
  if (name === 'SQLite') {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-storage-port-'));
    const databasePath = path.join(directory, 'review.sqlite');
    const storage = new SqliteReviewStorage(databasePath, {
      onCommit: (change) => changes.push(change as StorageChange),
    });
    return {
      harness: {
        name,
        storage,
        kernel: new ReviewKernel(storage),
        changes,
        factory: null,
        databasePath,
        snapshot: async () => snapshotSqlite(databasePath),
        close: () => storage.close(),
      },
      dispose: () => rmSync(directory, { recursive: true, force: true }),
    };
  }
  const factory = new IDBFactory();
  const storage = new IndexedDbReviewStorage({
    indexedDB: factory,
    onCommit: (change) => changes.push(change as StorageChange),
    ...(options.backupByteLimit === undefined ? {} : { backupByteLimit: options.backupByteLimit }),
    ...(options.validateAsset === undefined ? {} : { validateAsset: options.validateAsset }),
    ...(options.verifyAsset === undefined ? {} : { verifyAsset: options.verifyAsset }),
  });
  return {
    harness: {
      name,
      storage,
      kernel: new ReviewKernel(storage),
      changes,
      factory,
      databasePath: null,
      snapshot: () => snapshotIndexedDb(factory),
      close: () => {},
    },
    dispose: () => {},
  };
}

/**
 * Register one test per backend.
 *
 * Backends differ in storage mechanics but must agree on the semantics the
 * contract promises; running the same body twice is how drift gets caught.
 */
export function withBackends(
  title: string,
  body: (harness: StorageHarness) => Promise<void>,
  options: { backupByteLimit?: number } = {},
): void {
  for (const name of ['SQLite', 'IndexedDB'] as const) {
    test(`${title} (${name})`, async () => {
      const { harness, dispose } = createHarness(name, options);
      try {
        await body(harness);
      } finally {
        harness.close();
        dispose();
      }
    });
  }
}

/** Inject a document row the current rules cannot parse. */
export async function seedUnreadableDocument(
  harness: StorageHarness,
  row: Record<string, unknown> = { id: 'broken', body: 'recoverable' },
): Promise<void> {
  if (harness.factory) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = harness.factory!.open(DB_NAME);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('documents', 'readwrite');
      tx.objectStore('documents').add(row);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    return;
  }
  const databasePath = harness.databasePath!;
  const db = new DatabaseSync(databasePath);
  try {
    db.prepare(
      `INSERT INTO review_kernel_documents(id,position,payload)
       SELECT ?,coalesce(max(position)+1,0),? FROM review_kernel_documents`,
    ).run(String(row.id), JSON.stringify(row));
  } finally {
    db.close();
  }
}

/** Put a persisted tree revision directly at a boundary for overflow tests. */
export async function seedStoredTreeRevision(
  harness: StorageHarness,
  treeRevision: number,
): Promise<void> {
  if (harness.factory) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = harness.factory!.open(DB_NAME);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put({ key: 'treeRevision', value: treeRevision });
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    return;
  }
  const db = new DatabaseSync(harness.databasePath!);
  try {
    db.prepare('UPDATE review_kernel_layout SET tree_revision=? WHERE id=1').run(treeRevision);
  } finally {
    db.close();
  }
}
