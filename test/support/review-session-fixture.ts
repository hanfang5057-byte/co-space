import type {
  ReviewApiMethod,
  ReviewApiRequestMap,
  ReviewApiResultMap,
  ReviewChangeEvent,
  ReviewComment,
  ReviewDocument,
  ReviewSuggestion,
} from '../../packages/adapter-contract/src/index.ts';
import type { ReviewApi } from '../../packages/adapter-contract/src/index.ts';

type Handler<K extends ReviewApiMethod> = (
  args: ReviewApiRequestMap[K],
  options?: { signal?: AbortSignal },
) => Promise<ReviewApiResultMap[K]> | ReviewApiResultMap[K];

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export interface RecordedCall {
  method: ReviewApiMethod;
  args: unknown;
}

/** Minimal in-memory typed Review API server for controller tests. */
export class FakeReviewServer {
  readonly calls: RecordedCall[] = [];
  private readonly handlers = new Map<string, unknown>();
  private readonly subscribers = new Set<(event: ReviewChangeEvent) => void>();
  private readonly statusListeners = new Set<(status: 'connected' | 'disconnected') => void>();

  on<K extends ReviewApiMethod>(method: K, handler: Handler<K>): void {
    this.handlers.set(method, handler);
  }

  async request<K extends ReviewApiMethod>(
    method: K,
    args: ReviewApiRequestMap[K],
    options?: { signal?: AbortSignal },
  ): Promise<ReviewApiResultMap[K]> {
    this.calls.push({ method, args });
    const handler = this.handlers.get(method) as Handler<K> | undefined;
    if (!handler)
      throw Object.assign(new Error(`Unhandled ${method}`), { code: 'METHOD_NOT_FOUND' });
    return handler(args, options);
  }

  subscribeChanges = (
    listener: (event: ReviewChangeEvent) => void,
    onStatus?: (state: 'idle' | 'connecting' | 'connected' | 'disconnected') => void,
  ): (() => void) => {
    this.subscribers.add(listener);
    if (onStatus) {
      this.statusListeners.add((state) => onStatus(state));
    }
    return () => {
      this.subscribers.delete(listener);
    };
  };

  emit(event: ReviewChangeEvent): void {
    for (const listener of [...this.subscribers]) listener(event);
  }

  setStatus(status: 'connected' | 'disconnected'): void {
    for (const listener of [...this.statusListeners]) listener(status);
  }

  subscriberCount(): number {
    return this.subscribers.size;
  }

  api(): Pick<ReviewApi, 'request'> & { subscribeChanges?: ReviewApi['subscribeChanges'] } {
    return {
      request: this.request.bind(this),
      subscribeChanges: this.subscribeChanges,
    };
  }

  callsOf(method: ReviewApiMethod): unknown[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.args);
  }
}

export function commentFixture(
  overrides: Partial<ReviewComment> & Pick<ReviewComment, 'id'>,
): ReviewComment {
  return {
    docId: 'doc-1',
    quote: 'hello',
    body: 'please revise',
    status: 'pending',
    anchor: { from: 0, to: 5, version: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

export function suggestionFixture(
  overrides: Partial<ReviewSuggestion> & Pick<ReviewSuggestion, 'id'>,
): ReviewSuggestion {
  return {
    status: 'pending',
    baseVersion: 0,
    from: 0,
    to: 3,
    expected: 'hello',
    replacement: 'HELLO',
    order: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

export function documentFixture(
  overrides: Partial<ReviewDocument> & Pick<ReviewDocument, 'id'>,
): ReviewDocument {
  return {
    title: `Document ${overrides.id}`,
    content: 'hello world',
    version: 0,
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    suggestions: [],
    comments: [],
    editable: true,
    ...overrides,
  };
}

export function cloneDocument(document: ReviewDocument): ReviewDocument {
  return structuredClone(document);
}
