/**
 * The two axes along which a profile's data can change, read in one place.
 *
 * `layout` is the schema/row version the normalized migrations recorded;
 * `representation` identifies the active review storage format. Keeping both in one result
 * lets the writer, the reader and the offline CLI agree on what "up to date"
 * means instead of each probing a different table.
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import {
  hasKernelRows,
  hasKernelState,
  hasLegacyData,
  readKernelTreeRevision,
} from './kernel-state.ts';

/** How the review data is organized on disk. */
export type DataRepresentation = 'kernel' | 'aggregate' | 'normalized' | 'empty';

/**
 * Every representation a stored profile can be in.
 *
 * The open path must handle each one; tests iterate this list, so adding a
 * representation without a fixture fails to compile rather than shipping.
 */
export const DATA_REPRESENTATIONS = [
  'kernel',
  'aggregate',
  'normalized',
  'empty',
] as const satisfies readonly DataRepresentation[];

/** What a profile holds, and whether the current runtime can serve it as-is. */
export interface DataProfileState {
  /** Layout version recorded by the normalized migrations; 0 when it was never written. */
  layout: number;
  /** Organization of the stored review data. */
  representation: DataRepresentation;
  /** Documents the profile holds, under either representation. */
  documents: number;
  /** Whether opening requires converting the normalized rows first. */
  needsConversion: boolean;
}

const EMPTY: DataProfileState = {
  layout: 0,
  representation: 'empty',
  documents: 0,
  needsConversion: false,
};

const count = (db: DatabaseSync, sql: string): number => {
  const row = db.prepare(sql).get() as { n?: unknown } | undefined;
  return typeof row?.n === 'number' && Number.isSafeInteger(row.n) ? row.n : 0;
};

function readLayout(db: DatabaseSync): number {
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cospace_data_layout'")
      .get()
  )
    return 0;
  const row = db.prepare('SELECT version FROM cospace_data_layout WHERE id=1').get() as
    { version?: unknown } | undefined;
  return typeof row?.version === 'number' && Number.isSafeInteger(row.version) ? row.version : 0;
}

/**
 * Read the stored state of the profile at `databasePath`.
 *
 * The answer is derived from the tables themselves rather than from a cached
 * marker: a marker that claims "already upgraded" while the rows say otherwise
 * would skip a required conversion, which is how a profile goes silently empty.
 *
 * A missing database is reported as empty rather than thrown: callers that open
 * a new profile must not treat "nothing there yet" as an error.
 */
export function readDataState(databasePath: string): DataProfileState {
  if (!existsSync(databasePath)) return EMPTY;
  const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
  try {
    const layout = readLayout(db);
    if (hasKernelRows(db)) {
      readKernelTreeRevision(db);
      const documents = count(db, 'SELECT COUNT(*) AS n FROM review_kernel_documents');
      return { layout, representation: 'kernel', documents, needsConversion: false };
    }
    if (hasKernelState(db)) {
      // Count inside SQLite: the payload holds whole documents, and parsing it
      // just to report a number would cost more than the answer is worth.
      const row = db
        .prepare(
          "SELECT CASE WHEN json_valid(payload) THEN json_array_length(payload,'$.documents') END AS n FROM review_kernel_state WHERE id=1",
        )
        .get() as { n?: unknown } | undefined;
      const documents = typeof row?.n === 'number' && Number.isSafeInteger(row.n) ? row.n : 0;
      return { layout, representation: 'aggregate', documents, needsConversion: true };
    }
    if (hasLegacyData(db)) {
      const hasDocuments = Boolean(
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_documents'")
          .get(),
      );
      const documents = hasDocuments ? count(db, 'SELECT COUNT(*) AS n FROM review_documents') : 0;
      return { layout, representation: 'normalized', documents, needsConversion: true };
    }
    return { layout, representation: 'empty', documents: 0, needsConversion: false };
  } finally {
    db.close();
  }
}
