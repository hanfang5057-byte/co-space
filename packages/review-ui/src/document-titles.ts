/**
 * Document-title caches scoped to one adapter API. A host may use a separate
 * local database with IDs that match another adapter, so titles never share a
 * cache across core API instances.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { ReviewApiRequestMap, ReviewApiResultMap } from '../../adapter-contract/src/index.ts';

type ListDocuments = (
  method: 'listDocuments',
  args: ReviewApiRequestMap['listDocuments'],
) => Promise<ReviewApiResultMap['listDocuments']>;
interface TitleCache {
  titles: Map<string, string>;
  subscribe(listener: () => void): () => void;
  documentTitle(docId: string): string | undefined;
  remember(docId: string, title: string): void;
  load(): Promise<void>;
}
const caches = new WeakMap<ListDocuments, TitleCache>();
const emptyCache = createCache(null);

function createCache(request: ListDocuments | null): TitleCache {
  const titles = new Map();
  const listeners = new Set<() => void>();
  let loading: Promise<void> | null = null;
  const publish = () => {
    for (const listener of listeners) listener();
  };
  return {
    titles,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    documentTitle(docId: string) {
      return titles.get(docId);
    },
    remember(docId: string, title: string) {
      if (
        typeof docId !== 'string' ||
        typeof title !== 'string' ||
        title === '' ||
        titles.get(docId) === title
      )
        return;
      titles.set(docId, title);
      publish();
    },
    load() {
      if (loading !== null) return loading;
      if (typeof request !== 'function') return Promise.resolve();
      loading = request('listDocuments', {})
        .then((list) => {
          for (const doc of list) {
            if (typeof doc?.id === 'string' && typeof doc.title === 'string' && doc.title !== '')
              titles.set(doc.id, doc.title);
          }
        })
        .catch(() => {
          // A missing list operation is non-fatal; callers still have the ID as a label.
        })
        .finally(() => {
          loading = null;
          publish();
        });
      return loading;
    },
  };
}

function cacheFor(request: ListDocuments | null | undefined): TitleCache {
  if (typeof request !== 'function') return emptyCache;
  let cache = caches.get(request);
  if (!cache) {
    cache = createCache(request);
    caches.set(request, cache);
  }
  return cache;
}

export function documentTitle(
  docId: string | null | undefined,
  request: ListDocuments | null | undefined,
): string | undefined {
  if (typeof docId !== 'string') return undefined;
  return cacheFor(request).documentTitle(docId);
}

export function rememberDocumentTitle(
  docId: string,
  title: string,
  request: ListDocuments | null | undefined,
): void {
  cacheFor(request).remember(docId, title);
}

export function loadDocumentTitles(request: ListDocuments | null | undefined): Promise<void> {
  return cacheFor(request).load();
}

export function useDocumentTitle(
  docId: string | null | undefined,
  request: ListDocuments | null | undefined,
): string | null {
  const cache = cacheFor(request);
  useEffect(() => {
    if (typeof docId === 'string' && docId !== '' && !cache.titles.has(docId)) void cache.load();
  }, [cache, docId]);
  return useSyncExternalStore(
    cache.subscribe,
    () => (typeof docId === 'string' ? cache.documentTitle(docId) : undefined) ?? null,
    () => null,
  );
}
