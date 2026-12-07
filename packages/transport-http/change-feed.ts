/** Bounded, process-local change cursor used by the authenticated SSE adapter. */
export interface ChangeSet {
  treeRevision?: number;
  documentsChanged?: Array<{ id: string; revision?: number | null; deleted?: boolean }>;
}
type FeedPayload =
  | { type: 'changed'; documentId: string; revision?: number; kinds: string[]; deleted?: boolean }
  | { type: 'tree.changed'; treeRevision: number };
type FeedEvent = FeedPayload & { cursor: number };
type ChangeListener = (event: FeedEvent) => void;
export class ReviewChangeFeed {
  capacity: number;
  cursor: number;
  events: FeedEvent[];
  listeners: Set<ChangeListener>;
  constructor({ capacity = 512 }: { capacity?: number } = {}) {
    this.capacity = capacity;
    this.cursor = 0;
    this.events = [];
    this.listeners = new Set();
  }
  subscribeChanges(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  #publish(event: FeedPayload): void {
    const value = { ...event, cursor: ++this.cursor } as FeedEvent;
    this.events.push(value);
    if (this.events.length > this.capacity) this.events.shift();
    for (const listener of this.listeners) {
      try {
        listener(value);
      } catch {}
    }
  }
  publishKernelChange({ treeRevision, documentsChanged = [] }: ChangeSet = {}): void {
    for (const item of documentsChanged)
      this.#publish({
        type: 'changed',
        documentId: item.id,
        ...(typeof item.revision === 'number' ? { revision: item.revision } : {}),
        kinds: ['document.changed'],
        ...(item.deleted ? { deleted: true } : {}),
      });
    if (typeof treeRevision === 'number' && Number.isSafeInteger(treeRevision))
      this.#publish({ type: 'tree.changed', treeRevision });
  }
  getChangesAfter(cursor: number): { reset: boolean; cursor: number; events: FeedEvent[] } {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.cursor)
      return { reset: true, cursor: this.cursor, events: [] };
    const oldest = this.events[0]?.cursor ?? this.cursor + 1;
    if (cursor < oldest - 1) return { reset: true, cursor: this.cursor, events: [] };
    return {
      reset: false,
      cursor: this.cursor,
      events: this.events.filter((event) => event.cursor > cursor),
    };
  }
}
