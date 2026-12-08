import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDshDataHome, acquireProfileOwnership } from '../../../packages/profile/index.ts';
import { SqliteReviewStorage } from '../../../packages/storage-sqlite/src/review-storage.ts';
import { ReviewKernel, documentSummary } from '../../../packages/review-core/index.ts';
import { createHostApi } from '../../../packages/host-api/src/index.ts';
import {
  createChangeStreamHandler,
  type ChangeStreamRequest,
  type ChangeStreamResponse,
} from '../../../packages/transport-http/change-stream.ts';
import { ReviewChangeFeed } from '../../../packages/transport-http/change-feed.ts';
import { safeErrorCode, safeFaultDomain } from '../../../packages/diagnostics/src/index.ts';
import type { HostApiDispatch } from '../../../packages/host-api/src/index.ts';
import type {
  TreeMutationInput,
  SuggestionBatchInput,
} from '../../../packages/review-core/src/model.ts';

type Diagnostics = (event: string, fields?: Record<string, unknown>) => void;
const invalidInput = (): never => {
  throw Object.assign(new Error('Invalid operation arguments'), { code: 'INVALID_INPUT' });
};
const stringValue = (value: unknown): string =>
  typeof value === 'string' && value.length > 0 ? value : invalidInput();
const integerValue = (value: unknown): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : invalidInput();
const objectValue = (value: unknown): Record<string, unknown> => {
  if (value !== null && typeof value === 'object' && !Array.isArray(value))
    return Object.fromEntries(Object.entries(value));
  return invalidInput();
};
const nullableString = (value: unknown): string | null =>
  value === null || typeof value === 'string' ? value : invalidInput();
const suggestionInputs = (value: unknown): SuggestionBatchInput['suggestions'] => {
  if (!Array.isArray(value)) return invalidInput();
  return value.map((entry) => {
    const item = objectValue(entry);
    if (
      !Number.isSafeInteger(item.from) ||
      typeof item.from !== 'number' ||
      item.from < 0 ||
      !Number.isSafeInteger(item.to) ||
      typeof item.to !== 'number' ||
      item.to < item.from ||
      typeof item.expected !== 'string' ||
      typeof item.replacement !== 'string' ||
      typeof item.operationId !== 'string' ||
      item.operationId.length === 0 ||
      (item.author !== undefined && typeof item.author !== 'string') ||
      (item.explanation !== undefined && typeof item.explanation !== 'string')
    )
      return invalidInput();
    return {
      from: item.from,
      to: item.to,
      expected: item.expected,
      replacement: item.replacement,
      operationId: item.operationId,
      ...(typeof item.author === 'string' ? { author: item.author } : {}),
      ...(typeof item.explanation === 'string' ? { explanation: item.explanation } : {}),
    };
  });
};
type LocalSpaceOptions = Omit<Parameters<typeof createHostApi>[0], 'kernel'> & {
  home?: string;
  diagnostics?: Diagnostics;
  streamDiagnostics?: Diagnostics;
};
interface Runtime {
  changes: ReviewChangeFeed;
  storage: SqliteReviewStorage;
  kernel: ReviewKernel;
  api: ReturnType<typeof createHostApi>;
  events: ReturnType<typeof createChangeStreamHandler>;
  release: () => void;
}

export function createDshLocalSpace({
  home = resolveDshDataHome({}),
  prompt,
  getUser,
  resolveTarget,
  diagnostics = () => {},
  streamDiagnostics = diagnostics,
}: LocalSpaceOptions = {}) {
  let runtime: Runtime | null = null,
    opening: Promise<Runtime> | null = null,
    disposed = false;
  const ensure = () => {
    if (disposed)
      return Promise.reject(
        Object.assign(new Error('CoSpace plugin has been disposed'), {
          code: 'SERVICE_UNAVAILABLE',
        }),
      );
    if (runtime) return Promise.resolve(runtime);
    if (!opening)
      opening = Promise.resolve()
        .then(open)
        .catch((error) => {
          opening = null;
          throw error;
        });
    return opening;
  };
  const open = async () => {
    const started = performance.now();
    let release: (() => void) | undefined,
      storage: SqliteReviewStorage | undefined,
      api: ReturnType<typeof createHostApi> | undefined,
      events: ReturnType<typeof createChangeStreamHandler> | undefined;
    try {
      release = acquireProfileOwnership(home);
      const changes = new ReviewChangeFeed();
      storage = new SqliteReviewStorage(path.join(home, 'review.sqlite'), {
        diagnostics,
        onCommit: (change) => changes.publishKernelChange(change),
      });
      const kernel = new ReviewKernel(storage, {
        createId: randomUUID,
        now: () => new Date().toISOString(),
      });
      await kernel.recoverInterruptedSends();
      api = createHostApi({ kernel, prompt, getUser, resolveTarget });
      events = createChangeStreamHandler(changes, { diagnostics: streamDiagnostics });
      const current: Runtime = {
        changes,
        storage,
        kernel,
        api,
        events,
        release: release ?? (() => {}),
      };
      runtime = current;
      try {
        diagnostics('space.open', {
          outcome: 'success',
          durationMs: Math.round(performance.now() - started),
        });
      } catch {}
      return current;
    } catch (error: unknown) {
      events?.closeAll?.();
      api?.close?.();
      storage?.close();
      release?.();
      const code =
        error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
      try {
        diagnostics(code === 'SERVICE_ALREADY_RUNNING' ? 'space.blocked' : 'space.open', {
          level: 'warn',
          outcome: 'failure',
          errorCode: safeErrorCode(error),
          faultDomain: safeFaultDomain(error),
          durationMs: Math.round(performance.now() - started),
        });
      } catch {}
      throw error;
    }
  };
  const invoke =
    (name: string) =>
    (...args: unknown[]) =>
      ensure().then(async (current) => {
        const review = current.kernel;
        if (name === 'listSpaces') return [{ id: 'personal', name: 'Space' }];
        if (name === 'subscribeChanges') {
          const listener = args[0];
          if (typeof listener !== 'function') return invalidInput();
          return current.changes.subscribeChanges((event) => {
            Reflect.apply(listener, undefined, [event]);
          });
        }
        if (name === 'getChangesAfter')
          return current.changes.getChangesAfter(integerValue(args[0]));
        if (name === 'getTreeSnapshot') {
          const tree = await review.readTree();
          return { ...tree, documents: tree.documents.map(documentSummary) };
        }
        if (name === 'listDocuments' || name === 'getDocumentSummaries')
          return (await review.listDocuments()).map(documentSummary);
        if (name === 'getDocumentRevision')
          return (await review.readDocument(stringValue(args[0])))?.revision ?? null;
        if (name === 'readDocument') return review.readReviewDocument(stringValue(args[0]));
        if (name === 'listSuggestions') {
          const status = args[1];
          if (
            status !== undefined &&
            status !== 'all' &&
            status !== 'pending' &&
            status !== 'accepted' &&
            status !== 'rejected' &&
            status !== 'conflicted'
          )
            return invalidInput();
          return review.listSuggestions(stringValue(args[0]), status);
        }
        if (name === 'deleteDocument') {
          if (typeof args[0] === 'string')
            return review.deleteDocument({
              docId: stringValue(args[0]),
              baseTreeRevision: (await review.readTree()).treeRevision,
              operationId: randomUUID(),
            });
          const input = objectValue(args[0]);
          if (typeof input.operationId !== 'string') return invalidInput();
          return review.deleteDocument({
            docId: stringValue(input.docId),
            baseTreeRevision: integerValue(input.baseTreeRevision),
            operationId: input.operationId,
          });
        }
        if (name === 'moveNode' || name === 'deleteFolder' || name === 'renameFolder') {
          const input = objectValue(args[0]);
          const type: TreeMutationInput['type'] = name;
          if (typeof input.operationId !== 'string' || typeof input.nodeId !== 'string')
            return invalidInput();
          const mutation: TreeMutationInput = {
            type,
            operationId: input.operationId,
            nodeId: input.nodeId,
            baseTreeRevision: integerValue(input.baseTreeRevision),
            ...(input.parentId !== undefined ? { parentId: nullableString(input.parentId) } : {}),
            ...(input.beforeNodeId !== undefined
              ? { beforeNodeId: nullableString(input.beforeNodeId) }
              : {}),
            ...(input.name !== undefined ? { name: stringValue(input.name) } : {}),
          };
          return review.mutateTree(mutation);
        }
        if (name === 'proposeBatch') {
          const input = objectValue(args[0]);
          if (typeof input.docId !== 'string') return invalidInput();
          const suggestions = suggestionInputs(input.suggestions);
          const batch = {
            docId: input.docId,
            baseVersion: integerValue(input.baseVersion),
            suggestions,
            ...(input.commentId !== undefined ? { commentId: stringValue(input.commentId) } : {}),
          } satisfies SuggestionBatchInput;
          return review.proposeBatchWithComment(batch);
        }
        if (name === 'listComments')
          return (await review.readReviewDocument(stringValue(args[0])))?.comments || [];
        if (name === 'markInterruptedUnknown') return review.recoverInterruptedSends();
        const method: unknown = Reflect.get(review, name);
        if (typeof method !== 'function')
          throw Object.assign(new Error('Review operation is unavailable'), {
            code: 'METHOD_NOT_FOUND',
          });
        return Reflect.apply(method, review, args);
      });
  const space = new Proxy({} as ReviewKernel, {
    get: (_target, name) =>
      typeof name === 'string' && name !== 'close' ? invoke(name) : undefined,
  });
  const kernel = new Proxy({} as ReviewKernel, {
    get: (_target, name) =>
      typeof name === 'string'
        ? (...args: unknown[]) =>
            ensure().then(async (current) => {
              // The tool specs discover folders through `getTreeSnapshot`, which
              // the review API maps to `readTree`; the kernel itself has no such
              // method, so answer it before the generic operation lookup.
              if (name === 'getTreeSnapshot') {
                const tree = await current.kernel.readTree();
                return { ...tree, documents: tree.documents.map(documentSummary) };
              }
              const operation = (
                current.kernel as unknown as Record<
                  string,
                  ((...values: unknown[]) => unknown) | undefined
                >
              )[name];
              if (typeof operation !== 'function')
                throw Object.assign(new Error('Review operation is unavailable'), {
                  code: 'METHOD_NOT_FOUND',
                });
              return Reflect.apply(operation, current.kernel, args);
            })
        : undefined,
  });
  const dispatch = ((method: string, args?: Record<string, unknown>, peer?: unknown) =>
    ensure().then((current) =>
      (
        current.api.dispatch as unknown as (
          method: string,
          args?: Record<string, unknown>,
          peer?: unknown,
        ) => Promise<unknown>
      )(method, args, peer),
    )) as HostApiDispatch;
  const events = async (req: ChangeStreamRequest, res: ChangeStreamResponse): Promise<void> => {
    try {
      const current = await ensure();
      return current.events(req, res);
    } catch (error: unknown) {
      const fields =
        error !== null && typeof error === 'object' ? (error as { code?: unknown }) : {};
      res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(
        JSON.stringify({
          error: {
            code: typeof fields.code === 'string' ? fields.code : 'IO_ERROR',
            message: 'CoSpace could not open its data profile.',
          },
        }),
      );
    }
  };
  const close = async () => {
    if (disposed) return;
    disposed = true;
    const current = runtime || (await opening?.catch(() => null));
    runtime = null;
    if (!current) return;
    current.events.closeAll?.();
    current.api.close?.();
    current.storage.close();
    current.release();
    try {
      diagnostics('space.close', { outcome: 'success' });
    } catch {}
  };
  return { space, kernel, dispatch, events, ensure, close };
}
