/**
 * Optional signed-in user supplied by the adapter for local comment attribution.
 *
 * One read per page load is shared by the Space page and every Sidebar review
 * panel. A missing identity capability, signed-out state, or failed request
 * resolves to `null`, and comment cards keep their localized fallback author.
 */
import { useEffect, useSyncExternalStore } from 'react';

export interface CurrentUser {
  signedIn: boolean;
  name?: string;
  avatarUrl?: string;
}
type IdentityRequest = () => Promise<CurrentUser | null> | CurrentUser | null;
interface IdentityStore {
  user: CurrentUser | null;
  loaded: boolean;
  loading: Promise<void> | null;
  subscribe(listener: () => void): () => void;
  getSnapshot(): CurrentUser | null;
  load(): Promise<void>;
}
const stores = new WeakMap<IdentityRequest, IdentityStore>();
const anonymousIdentity: IdentityRequest = async () => null;

function createStore(request: IdentityRequest): IdentityStore {
  const listeners = new Set<() => void>();
  const store = {
    user: null as CurrentUser | null,
    loaded: false,
    loading: null as Promise<void> | null,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot(): CurrentUser | null {
      return store.user;
    },
    load() {
      if (store.loading !== null) return store.loading;
      if (store.loaded) return Promise.resolve();
      store.loading = Promise.resolve(request())
        .then((value) => {
          store.user = value && value.signedIn ? value : null;
          store.loaded = true;
        })
        .catch(() => {
          // The endpoint is optional; attribution falls back without a user.
          store.user = null;
          store.loaded = true;
        })
        .finally(() => {
          store.loading = null;
          for (const listener of listeners) listener();
        });
      return store.loading;
    },
  };
  return store;
}

function storeFor(request: IdentityRequest): IdentityStore {
  let store = stores.get(request);
  if (!store) {
    store = createStore(request);
    stores.set(request, store);
  }
  return store;
}

/**
 * Subscribe to the signed-in account.
 * @param {() => Promise<unknown>|unknown} request - optional adapter identity bridge.
 * @returns {{signedIn: boolean, name: string|null, avatarUrl: string|null}|null} account or null.
 */
export function useCurrentUser(request: IdentityRequest = anonymousIdentity): CurrentUser | null {
  const store = storeFor(request);
  useEffect(() => {
    if (!store.loaded) void store.load();
  }, [store]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot, () => null);
}
