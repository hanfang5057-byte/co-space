/** Validate and restore a browser backup, single-file or chunked. */
import {
  BACKUP_DATABASE_VERSION,
  BACKUP_STORES,
  MAX_CHUNKED_BACKUP_BYTES,
  readBackupManifest,
  validateBackup,
} from './backup.ts';
import type { AssetBackupValidator, AssetBackupVerifier, BackupManifest } from './backup.ts';
import { fail } from './errors.ts';
import { digestText } from './fingerprint.ts';
import { placementOfRow } from './placements.ts';
import { isRecord } from './records.ts';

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

/** Join one chunked selection and verify it against the manifest first. */
export async function restoreBackupParts(
  db: IDBDatabase,
  parts: string[],
  manifest: unknown,
  validateAsset?: AssetBackupValidator,
  verifyAsset?: AssetBackupVerifier,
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
  return restoreWithin(db, joined, MAX_CHUNKED_BACKUP_BYTES, validateAsset, verifyAsset);
}

/** Restore one archive into an empty profile. */
export function restoreBackupText(
  db: IDBDatabase,
  text: string,
  limit: number,
  validateAsset?: AssetBackupValidator,
  verifyAsset?: AssetBackupVerifier,
): Promise<{ documents: number; folders: number; preserved: number }> {
  return restoreWithin(db, text, limit, validateAsset, verifyAsset);
}

async function restoreWithin(
  db: IDBDatabase,
  text: string,
  limit: number,
  validateAsset?: AssetBackupValidator,
  verifyAsset?: AssetBackupVerifier,
): Promise<{ documents: number; folders: number; preserved: number }> {
  if (new TextEncoder().encode(text).byteLength > limit)
    fail('LIMIT_EXCEEDED', 'The backup file is too large.');
  let backup: unknown;
  try {
    backup = JSON.parse(text);
  } catch {
    fail('INVALID_INPUT', 'The backup file is not valid JSON.');
  }
  const { stores, preserved } = validateBackup(backup, BACKUP_DATABASE_VERSION, validateAsset);
  if (verifyAsset) {
    for (const record of stores.meta) {
      if (
        isRecord(record) &&
        typeof record.key === 'string' &&
        record.key.startsWith('asset:') &&
        !(await verifyAsset(record.key, record.value))
      )
        fail('INVALID_INPUT', 'The backup contains an undecodable image asset record.');
    }
  }
  return new Promise((resolve, reject) => {
    const tx = db.transaction([...BACKUP_STORES, 'placements'], 'readwrite');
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
          // Placements are derived state; keep them in step with the imported
          // documents, including rows the current rules preserve unread.
          const placements = tx.objectStore('placements');
          placements.clear();
          for (const record of stores.documents) {
            const placement = placementOfRow(record);
            if (placement) placements.put(placement);
          }
        } catch (error) {
          abort(error);
        }
      };
      request.onerror = () => abort(request.error);
    }
    tx.oncomplete = () => {
      resolve({ documents: stores.documents.length, folders: stores.folders.length, preserved });
    };
    tx.onabort = tx.onerror = () => {
      reject(failure || tx.error || new Error('IndexedDB backup restore failed'));
    };
  });
}
