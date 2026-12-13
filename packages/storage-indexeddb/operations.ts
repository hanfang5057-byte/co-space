import { isRecord } from './records.ts';

// IndexedDB v1/v2 kept the request as JSON and lacked the documentId index key.
export function operationBelongsTo(
  row: Record<string, unknown>,
  removed: ReadonlySet<string>,
): boolean {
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

/**
 * Expire operations that can no longer describe a live document.
 *
 * Rows written since the `documentId` index exists are found with one query per
 * removed document. Rows from older builds have no index entry, so the store is
 * still scanned when the index count shows such rows; that fallback is the only
 * full scan left in delete and repair, and it disappears once legacy rows are
 * rewritten. Unattributable rows stay untouched.
 */
export function expireOperations(
  ops: IDBObjectStore,
  removed: ReadonlySet<string>,
  abort: (error: unknown) => void,
): void {
  if (removed.size === 0) return;
  const expireRow = (row: unknown) => {
    if (!isRecord(row) || typeof row.id !== 'string' || row.expired === true) return;
    ops.put({
      id: row.id,
      fingerprint: typeof row.fingerprint === 'string' ? '' : row.fingerprint,
      expired: true,
    });
  };
  const scanLegacy = () => {
    const total = ops.count();
    const indexed = ops.index('documentId').count();
    let ready = 0;
    const compare = () => {
      if (++ready !== 2) return;
      // Every row carries the document index key, so the targeted queries above
      // covered the store and the legacy shapes cannot add anything.
      if (total.result === indexed.result) return;
      const scan = ops.openCursor();
      scan.onsuccess = () => {
        try {
          const cursor = scan.result;
          if (!cursor) return;
          const row: unknown = cursor.value;
          if (
            isRecord(row) &&
            row.expired !== true &&
            typeof row.documentId !== 'string' &&
            operationBelongsTo(row, removed)
          )
            cursor.update({
              id: cursor.primaryKey,
              fingerprint: typeof row.fingerprint === 'string' ? '' : row.fingerprint,
              expired: true,
            });
          cursor.continue();
        } catch (error) {
          abort(error);
        }
      };
      scan.onerror = () => abort(scan.error);
    };
    total.onsuccess = compare;
    total.onerror = () => abort(total.error);
    indexed.onsuccess = compare;
    indexed.onerror = () => abort(indexed.error);
  };
  let pending = removed.size;
  for (const id of removed) {
    const request = ops.index('documentId').getAll(id) as IDBRequest<unknown[]>;
    request.onsuccess = () => {
      try {
        for (const row of request.result) expireRow(row);
        if (--pending === 0) scanLegacy();
      } catch (error) {
        abort(error);
      }
    };
    request.onerror = () => abort(request.error);
  }
}
