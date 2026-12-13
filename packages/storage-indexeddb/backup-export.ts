/** Serialize and measure the IndexedDB profile for browser backups. */
import {
  BACKUP_FORMAT,
  BACKUP_DATABASE_VERSION,
  BACKUP_ENVELOPE_OVERHEAD,
  BACKUP_FORMAT_VERSION,
  BACKUP_PART_BYTES,
  BACKUP_STORE_OVERHEAD,
  BACKUP_STORES,
  backupPartName,
  MAX_CHUNKED_BACKUP_BYTES,
  recordBytes,
} from './backup.ts';
import type { BackupEstimate, BackupManifest, BackupStores } from './backup.ts';
import { fail } from './errors.ts';
import { digestText } from './fingerprint.ts';
import { requestValue } from './idb.ts';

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

/** Estimate the archive size without building it. */
export async function estimateBackup(db: IDBDatabase): Promise<BackupEstimate> {
  const tx = db.transaction([...BACKUP_STORES], 'readonly');
  const measured = await Promise.all(BACKUP_STORES.map((name) => countStore(tx.objectStore(name))));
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
}

/** Serialize every store once; callers decide how to bound the result. */
export async function exportText(db: IDBDatabase): Promise<{
  text: string;
  exportedAt: string;
  counts: { documents: number; folders: number; operations: number };
}> {
  const tx = db.transaction([...BACKUP_STORES], 'readonly');
  const stores = Object.fromEntries(
    await Promise.all(
      BACKUP_STORES.map(async (name) => [name, await requestValue(tx.objectStore(name).getAll())]),
    ),
  ) as BackupStores;
  const exportedAt = new Date().toISOString();
  return {
    text: JSON.stringify({
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      databaseVersion: BACKUP_DATABASE_VERSION,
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
}

/** Export one archive below the single-file ceiling. */
export async function exportBackupText(db: IDBDatabase, limit: number): Promise<string> {
  const estimate = await estimateBackup(db);
  if (estimate.bytes > limit)
    fail('RESULT_TOO_LARGE', 'The browser profile is too large to export as one backup file.', {
      estimatedBytes: estimate.bytes,
      historyBytes: estimate.historyBytes,
    });
  const { text } = await exportText(db);
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > limit)
    fail('RESULT_TOO_LARGE', 'The browser profile is too large to export as one backup file.', {
      estimatedBytes: bytes,
    });
  return text;
}

/** Export the same archive split into independent UTF-8-safe text parts. */
export async function exportBackupChunks(
  db: IDBDatabase,
  maxPartBytes: number = BACKUP_PART_BYTES,
): Promise<{ parts: string[]; manifest: BackupManifest }> {
  if (!Number.isSafeInteger(maxPartBytes) || maxPartBytes <= 0)
    fail('INVALID_INPUT', 'The backup part size must be a positive integer.');
  const { text: serialized, exportedAt, counts } = await exportText(db);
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
    if (end === offset) fail('INVALID_INPUT', 'The backup part size cannot fit a UTF-8 character.');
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
      databaseVersion: BACKUP_DATABASE_VERSION,
      exportedAt,
      parts: parts.length,
      totalBytes: encoded.byteLength,
      sha256: await digestText(text),
      ...counts,
      files,
    },
  };
}
