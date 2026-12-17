import path from 'node:path';
import { createId } from '@cospace/id';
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

type Diagnostics = (event: string, fields?: Record<string, unknown>) => void;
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
        createId,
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
              const operation: unknown = Reflect.get(current.kernel, name);
              if (typeof operation !== 'function')
                throw Object.assign(new Error('Review operation is unavailable'), {
                  code: 'METHOD_NOT_FOUND',
                });
              return Reflect.apply(operation, current.kernel, args);
            })
        : undefined,
  });
  // The transport boundary stays untyped until `createHostApi.dispatchRaw`
  // validates the method, request, and response against the shared contract.
  const dispatchRaw = (method: unknown, args?: unknown, peer?: unknown): Promise<unknown> =>
    ensure().then((current) => current.api.dispatchRaw(method, args, peer));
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
  return { kernel, dispatchRaw, events, ensure, close };
}
