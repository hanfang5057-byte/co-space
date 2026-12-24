import type { FolderNode, ReviewDocument } from '@cospace/review-core';
import { fail } from './errors.ts';
import { canonical, canonicalFolder, isNonNegativeInteger, isRecord } from './records.ts';

export const BACKUP_FORMAT = 'cospace-browser-backup';
export const BACKUP_FORMAT_VERSION = 1;
/**
 * Logical profile version recorded in a backup.
 *
 * Placements are derived state, so adding the internal store does not change
 * the file format: older backups with this version stay restorable and a new
 * backup stays readable by a build that has no placements store.
 */
export const BACKUP_DATABASE_VERSION = 3;
export const BACKUP_STORES = ['documents', 'folders', 'meta', 'operations'] as const;
/** One profile backup must stay below this many UTF-8 bytes. */
export const MAX_BACKUP_BYTES = 32 * 1024 * 1024;
/** A chunked export may exceed the single-file limit, up to this size. */
export const MAX_CHUNKED_BACKUP_BYTES = 256 * 1024 * 1024;
/** Maximum UTF-8 bytes in one exported part by default. */
export const BACKUP_PART_BYTES = 4 * 1024 * 1024;
/** Estimated JSON scaffolding per store: keys, brackets and separators. */
export const BACKUP_STORE_OVERHEAD = 64;
/** Estimated bytes for the archive envelope (format, version, timestamp, keys). */
export const BACKUP_ENVELOPE_OVERHEAD = 160;

export type BackedUpStore = (typeof BACKUP_STORES)[number];
export type BackupStores = Record<BackedUpStore, unknown[]>;
export type AssetBackupValidator = (key: string, value: unknown) => boolean;
export type AssetBackupVerifier = (key: string, value: unknown) => boolean | Promise<boolean>;

const ASSET_KEY_PREFIX = 'asset:';
const ASSET_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** Structural fallback; hosts that can decode assets inject the full contract validator. */
function defaultAssetValidator(key: string, value: unknown): boolean {
  const id = key.slice(ASSET_KEY_PREFIX.length);
  if (!/^[0-9A-Za-z]{16}$/.test(id) || !isRecord(value)) return false;
  return (
    value.id === id &&
    (value.docId === null || (typeof value.docId === 'string' && value.docId.length > 0)) &&
    typeof value.name === 'string' &&
    value.name.length > 0 &&
    value.name.length <= 240 &&
    typeof value.mimeType === 'string' &&
    ASSET_MIME_TYPES.has(value.mimeType) &&
    isNonNegativeInteger(value.size) &&
    value.size > 0 &&
    value.size <= 10 * 1024 * 1024 &&
    typeof value.createdAt === 'string' &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    typeof value.base64 === 'string' &&
    value.base64.length > 0
  );
}

/** What one pass over the stored tree found, without keeping row contents. */
export interface TreeSnapshot {
  documents: ReviewDocument[];
  folders: FolderNode[];
  invalidDocuments: number;
  invalidFolders: number;
  misplacedDocuments: number;
}

/** What the parts of a chunked export cover, for the accompanying manifest. */
export interface BackupManifest {
  format: string;
  formatVersion: 2;
  databaseVersion: number;
  exportedAt: string;
  parts: number;
  totalBytes: number;
  sha256: string | null;
  documents: number;
  folders: number;
  operations: number;
  files: { name: string; sha256: string | null; bytes: number }[];
}

/**
 * Read and validate the manifest written beside the parts of a chunked export.
 *
 * The manifest is untrusted input: the user selects it as a file and it may have
 * been edited or replaced. Only the documented fields are read, and a manifest
 * must describe at least one part with one file entry per part. A `null` digest
 * is accepted for a manifest written where WebCrypto was unavailable; the restore
 * then verifies sizes and part count only. Callers still compare the digests in
 * `restoreBackupParts` before writing anything.
 */
export function readBackupManifest(value: unknown): BackupManifest | null {
  if (!isRecord(value)) return null;
  if (value.format !== BACKUP_FORMAT || value.formatVersion !== 2) return null;
  if (!isNonNegativeInteger(value.databaseVersion)) return null;
  if (typeof value.exportedAt !== 'string') return null;
  if (!isNonNegativeInteger(value.parts) || value.parts < 1) return null;
  if (!isNonNegativeInteger(value.totalBytes)) return null;
  if (value.sha256 !== null && typeof value.sha256 !== 'string') return null;
  const counts: Record<'documents' | 'folders' | 'operations', number> = {
    documents: 0,
    folders: 0,
    operations: 0,
  };
  for (const key of ['documents', 'folders', 'operations'] as const) {
    const count = value[key];
    if (!isNonNegativeInteger(count)) return null;
    counts[key] = count;
  }
  if (!Array.isArray(value.files) || value.files.length !== value.parts) return null;
  const files: BackupManifest['files'] = [];
  for (const entry of value.files) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || entry.name === '') return null;
    if (!isNonNegativeInteger(entry.bytes)) return null;
    if (entry.sha256 !== null && typeof entry.sha256 !== 'string') return null;
    files.push({ name: entry.name, sha256: entry.sha256, bytes: entry.bytes });
  }
  return {
    format: BACKUP_FORMAT,
    formatVersion: 2,
    databaseVersion: value.databaseVersion,
    exportedAt: value.exportedAt,
    parts: value.parts,
    totalBytes: value.totalBytes,
    sha256: value.sha256,
    ...counts,
    files,
  };
}

/** File name of one part; zero-padded so a directory listing sorts correctly. */
export function backupPartName(exportedAt: string, index: number, total: number): string {
  const date = exportedAt.slice(0, 10);
  const width = Math.max(2, String(total).length);
  return `cospace-browser-backup-${date}.part${String(index).padStart(width, '0')}-of-${String(total).padStart(width, '0')}.json`;
}

export interface BackupEstimate {
  bytes: number;
  documents: number;
  folders: number;
  operations: number;
  historyBytes: number;
}

const encoder = new TextEncoder();

/** UTF-8 bytes a stored row contributes to the serialized backup. */
export const recordBytes = (record: unknown): number =>
  encoder.encode(JSON.stringify(record) ?? '').byteLength;

function isStoredFingerprint(value: unknown): boolean {
  if (typeof value === 'string') return true;
  return (
    isRecord(value) &&
    value.algorithm === 'sha256' &&
    typeof value.value === 'string' &&
    isNonNegativeInteger(value.length)
  );
}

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

/**
 * Read the raw stores once and separate readable rows from the ones the current
 * rules cannot parse. Nothing is dropped here: callers decide whether a write
 * may proceed.
 */
export function inspectTreeStores(rawDocuments: unknown, rawFolders: unknown): TreeSnapshot {
  const documents: ReviewDocument[] = [];
  let invalidDocuments = 0;
  for (const value of Array.isArray(rawDocuments) ? rawDocuments : []) {
    const document = canonical(value);
    if (document === null) {
      invalidDocuments += 1;
      continue;
    }
    documents.push(document);
  }
  const folders: FolderNode[] = [];
  let invalidFolders = 0;
  for (const value of Array.isArray(rawFolders) ? rawFolders : []) {
    const folder = canonicalFolder(value);
    if (folder === null) {
      invalidFolders += 1;
      continue;
    }
    folders.push(folder);
  }
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const broken = new Set<string>();
  for (const folder of folders)
    if (folder.parentId !== null && !byId.has(folder.parentId)) broken.add(folder.id);
  const settled = new Set<string>();
  for (const folder of folders) {
    const path: string[] = [];
    let current: string | null = folder.id;
    while (current !== null && !settled.has(current)) {
      if (path.includes(current)) {
        for (const id of path) broken.add(id);
        break;
      }
      const parent = byId.get(current);
      if (parent === undefined) {
        for (const id of path) broken.add(id);
        break;
      }
      path.push(current);
      current = parent.parentId;
    }
    for (const id of path) settled.add(id);
  }
  invalidFolders += broken.size;
  const misplacedDocuments = documents.filter(
    (document) => document.parentId != null && !byId.has(document.parentId),
  ).length;
  return { documents, folders, invalidDocuments, invalidFolders, misplacedDocuments };
}

/**
 * Refuse to mutate a tree while any stored row cannot be accounted for.
 *
 * Directory rules need a complete view, including all children of a folder.
 * The counts let the interface offer a backup and an explicit repair.
 */
export function assertTreeIntegrity(snapshot: TreeSnapshot): void {
  if (snapshot.invalidDocuments === 0 && snapshot.invalidFolders === 0) return;
  fail('UNSUPPORTED_SCHEMA', 'Some stored records cannot be read, so the change was not applied.', {
    documents: snapshot.invalidDocuments,
    folders: snapshot.invalidFolders,
  });
}

/**
 * Validate an imported backup.
 *
 * Documents that fail the current rules are kept verbatim and counted in
 * `preserved`: a backup is the user's last copy, so refusing the whole file
 * would make the export useless. Structural problems (a malformed store, a
 * broken folder graph, a document pointing at a missing folder) still reject the
 * file, because those cannot be repaired row by row.
 */
export function validateBackup(
  value: unknown,
  databaseVersion: number,
  validateAsset: AssetBackupValidator = defaultAssetValidator,
): { stores: BackupStores; preserved: number } {
  if (
    !isRecord(value) ||
    value.format !== BACKUP_FORMAT ||
    value.formatVersion !== BACKUP_FORMAT_VERSION ||
    value.databaseVersion !== databaseVersion ||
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
      if (
        name === 'meta' &&
        typeof key === 'string' &&
        key.startsWith(ASSET_KEY_PREFIX) &&
        !validateAsset(key, recordValue.value)
      )
        fail('INVALID_INPUT', 'The backup contains an invalid image asset record.');
    }
  }

  const folders = new Map<string, string | null>();
  for (const value of entries.folders as unknown[]) {
    const folder = canonicalFolder(value);
    if (folder === null || !isNonNegativeInteger((value as { sortOrder?: unknown }).sortOrder ?? 0))
      fail('INVALID_INPUT', 'The backup contains an invalid folder.');
    folders.set(folder.id, folder.parentId);
  }
  const settled = new Set<string>();
  for (const [id, parentId] of folders) {
    if (parentId !== null && !folders.has(parentId))
      fail('INVALID_INPUT', 'The backup contains a folder with a missing parent.');
    const path: string[] = [];
    let current: string | null = id;
    while (current !== null && !settled.has(current)) {
      if (path.includes(current)) fail('INVALID_INPUT', 'The backup contains a folder cycle.');
      path.push(current);
      current = folders.get(current) ?? null;
    }
    for (const folderId of path) settled.add(folderId);
  }
  let preserved = 0;
  for (const value of entries.documents as unknown[]) {
    const document = canonical(value);
    if (document === null) {
      preserved += 1;
      continue;
    }
    if (document.parentId != null && !folders.has(document.parentId))
      fail('INVALID_INPUT', 'The backup contains a document with a missing parent.');
  }
  for (const value of entries.operations as unknown[]) {
    // Operations carry either the legacy request string or a digest object, and
    // a pruned operation keeps its row without a payload.
    if (!isRecord(value) || !isStoredFingerprint(value.fingerprint))
      fail('INVALID_INPUT', 'The backup contains an invalid operation record.');
    if (value.expired !== true && !Object.hasOwn(value, 'result'))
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
  return { stores: entries as BackupStores, preserved };
}
