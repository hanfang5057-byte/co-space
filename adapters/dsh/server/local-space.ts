import path from 'node:path';
import { createId } from '@cospace/id';
import { resolveDshDataHome, acquireProfileOwnership } from '../../../packages/profile/index.ts';
import { SqliteReviewStorage } from '../../../packages/storage-sqlite/src/review-storage.ts';
import { ReviewKernel } from '../../../packages/review-core/index.ts';
import { createHostApi } from '../../../packages/host-api/src/index.ts';
import { createKernelReviewToolService } from '@cospace/transport-mcp/kernel-service';
import type { ReviewToolService } from '@cospace/transport-mcp/service';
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
  toolService: ReviewToolService;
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
      api = createHostApi({ kernel, prompt, getUser, resolveTarget, assets: storage.assets });
      events = createChangeStreamHandler(changes, { diagnostics: streamDiagnostics });
      const current: Runtime = {
        changes,
        storage,
        kernel,
        toolService: createKernelReviewToolService(kernel),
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
  const toolService: ReviewToolService = {
    createDocument: async (input) => (await ensure()).toolService.createDocument(input),
    readDocument: async (docId) => (await ensure()).toolService.readDocument(docId),
    readCollaboration: async (docId) => (await ensure()).toolService.readCollaboration(docId),
    getTreeSnapshot: async () => (await ensure()).toolService.getTreeSnapshot(),
    listSuggestions: async (docId, status) =>
      (await ensure()).toolService.listSuggestions(docId, status),
    propose: async (input) => (await ensure()).toolService.propose(input),
    proposeBatch: async (input) => (await ensure()).toolService.proposeBatch(input),
  };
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
  return { toolService, dispatchRaw, events, ensure, close };
}
