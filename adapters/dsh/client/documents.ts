/**
 * Pure helpers behind the document picker and the `@` reference menu.
 *
 * Kept out of the plugin entry so the filtering, candidate shape, reference
 * payload, and cache lifetime can be tested without React or a DSH page.
 */

/** Reference source id; must equal the registered input-trigger source name. */
export const REFERENCE_SOURCE = 'CoSpace';

export interface PickerDocument {
  id: string;
  title?: string;
  pending?: number;
  [key: string]: unknown;
}
const referenceFor = (docId: string) => `space:${encodeURIComponent(String(docId))}`;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function parsePickerDocument(value: unknown): PickerDocument | null {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0) return null;
  if (value.title !== undefined && typeof value.title !== 'string') return null;
  if (
    value.pending !== undefined &&
    (typeof value.pending !== 'number' || !Number.isSafeInteger(value.pending) || value.pending < 0)
  )
    return null;
  return {
    id: value.id,
    ...(typeof value.title === 'string' ? { title: value.title } : {}),
    ...(typeof value.pending === 'number' ? { pending: value.pending } : {}),
  };
}

const titleOf = (doc: Partial<PickerDocument> | null | undefined) =>
  typeof doc?.title === 'string' && doc.title.trim() !== ''
    ? doc.title.trim()
    : String(doc?.id ?? '');

/**
 * Documents matching a live query, in host order.
 * @param {ReadonlyArray<object>} documents - rows from `listDocuments`.
 * @param {string} [query] - menu query typed after `@`.
 * @param {number} [limit] - maximum candidates.
 * @returns {Array<object>} matching documents.
 */
export function filterDocuments(
  documents: ReadonlyArray<unknown>,
  query = '',
  limit = 50,
): PickerDocument[] {
  const needle = String(query ?? '')
    .trim()
    .toLocaleLowerCase();
  const rows = [];
  for (const value of documents ?? []) {
    const doc = parsePickerDocument(value);
    if (!doc) continue;
    const title = titleOf(doc);
    if (
      needle &&
      !title.toLocaleLowerCase().includes(needle) &&
      !doc.id.toLocaleLowerCase().includes(needle)
    )
      continue;
    rows.push(doc);
    if (rows.length >= limit) break;
  }
  return rows;
}

/**
 * The value the composer stores for one document reference.
 * @param {{id: string, title?: string}} doc - document row.
 * @returns {{source: string, ref: string, label: string, appearance: 'file', clipboardText: string}}
 */
export function referenceInsertFor(doc: PickerDocument) {
  const reference = referenceFor(doc.id);
  return {
    source: REFERENCE_SOURCE,
    ref: reference,
    label: titleOf(doc),
    appearance: 'file',
    clipboardText: reference,
  };
}

/**
 * One `@` menu candidate. `name` is the identity the menu searches and the
 * exact-match key; `value` carries the document id back through `onPick`.
 * @param {object} doc - document row.
 * @returns {object} input-trigger candidate.
 */
export function documentCandidate(doc: PickerDocument) {
  return {
    name: doc.id,
    label: titleOf(doc),
    value: doc.id,
    icon: 'file',
    ...(typeof doc.pending === 'number' && Number.isFinite(doc.pending) && doc.pending > 0
      ? { hint: String(doc.pending) }
      : {}),
  };
}

/**
 * Cache one `listDocuments` call for a short window so typing in the `@` menu
 * does not call the host on every keystroke. Concurrent callers share one
 * in-flight request.
 * @param {() => Promise<unknown>} load - performs the host call.
 * @param {{ttlMs?: number, now?: () => number}} [options] - lifetime controls.
 * @returns {{load: (options?: {signal?: AbortSignal}) => Promise<Array<object>>, peek: () => Array<object>, invalidate: () => void}}
 */
export function createDocumentCache(
  load: () => Promise<unknown>,
  { ttlMs = 3_000, now = Date.now }: { ttlMs?: number; now?: () => number } = {},
) {
  let fetchedAt = -Infinity;
  let value: PickerDocument[] = [];
  let pending: Promise<PickerDocument[]> | null = null;
  return {
    async load(): Promise<PickerDocument[]> {
      if (now() - fetchedAt < ttlMs) return value;
      if (pending !== null) return pending;
      // Start the request in this tick so a caller that awaits immediately sees
      // the same in-flight promise the next caller joins.
      let started;
      try {
        started = load();
      } catch (error) {
        pending = null;
        throw error;
      }
      pending = Promise.resolve(started)
        .then((list): PickerDocument[] => {
          value = filterDocuments(Array.isArray(list) ? list : []);
          fetchedAt = now();
          return value;
        })
        .finally(() => {
          pending = null;
        });
      return pending;
    },
    peek() {
      return value;
    },
    invalidate() {
      fetchedAt = -Infinity;
    },
  };
}
