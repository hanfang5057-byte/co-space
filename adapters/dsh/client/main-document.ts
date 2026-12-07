/**
 * The document the main CoSpace panel shows.
 *
 * A right-Sidebar tab action or an action card can ask the page to open one
 * document; the page subscribes so it follows without a reload. Kept outside
 * React so both the adapter and the page share one value.
 */

/**
 * Build the observable document selection.
 * @returns {{get: () => string|null, set: (id: string|null) => void, subscribe: (listener: (id: string|null) => void) => () => void}} store.
 */
export function createMainDocumentStore(): {
  get(): string | null;
  set(next: string | null): void;
  subscribe(listener: (id: string | null) => void): () => void;
} {
  let current: string | null = null;
  const listeners = new Set<(id: string | null) => void>();
  const publish = () => {
    for (const listener of [...listeners]) listener(current);
  };
  return {
    get: () => current,
    set(next: string | null) {
      const value = typeof next === 'string' && next !== '' ? next : null;
      if (value === current) return;
      current = value;
      publish();
    },
    subscribe(listener: (id: string | null) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
