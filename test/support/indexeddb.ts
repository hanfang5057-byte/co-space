import { IDBFactory } from 'fake-indexeddb';

const DB_NAME = 'cospace-review-prototype';
const STORES = ['documents', 'folders', 'meta', 'operations', 'placements'] as const;

export type RawStores = Record<(typeof STORES)[number], Record<string, unknown>[]>;

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function open(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Read every store verbatim, including rows the model rejects. */
export async function readRawStores(factory: IDBFactory): Promise<RawStores> {
  const db = await open(factory);
  try {
    const tx = db.transaction([...STORES], 'readonly');
    const entries = await Promise.all(
      STORES.map(async (name) => [
        name,
        await requestValue<Record<string, unknown>[]>(tx.objectStore(name).getAll()),
      ]),
    );
    return Object.fromEntries(entries) as RawStores;
  } finally {
    db.close();
  }
}
