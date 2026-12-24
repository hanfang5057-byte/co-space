import {
  safeErrorCode,
  safeFaultDomain,
  safeOperation,
  validRequestId,
} from '../diagnostics/src/index.ts';
import { createId } from '@cospace/id';
/** Host-neutral JSON HTTP transport for the review UI. */
export const COSPACE_API_PATH = '/cospace-api';
export const COSPACE_EVENTS_PATH = '/cospace-events';
const rejectedCodes = new Set([
  'INVALID_INPUT',
  'FORBIDDEN',
  'UNAUTHORIZED',
  'LIMIT_EXCEEDED',
  'METHOD_NOT_FOUND',
  'CONFLICT',
  'VERSION_CONFLICT',
  'TREE_CONFLICT',
  'OPERATION_ID_CONFLICT',
  'DECISION_CONFLICT',
  'ANCHOR_STALE',
  'DOCUMENT_NOT_FOUND',
  'SUGGESTION_NOT_FOUND',
  'COMMENT_NOT_FOUND',
]);

type DiagnosticLogger = (event: string, fields?: Record<string, unknown>) => void;
export type HttpRequest = AsyncIterable<Uint8Array> & {
  method?: string;
  url?: string;
  headers?: Record<string, string | undefined>;
};
export interface HttpResponse {
  setHeader?: (key: string, value: string) => void;
  writeHead: (status: number, headers?: Record<string, string>) => void;
  end: (body?: string) => void;
}

/**
 * Build one JSON POST handler for the review API.
 * @param {{ dispatchRaw: (method: unknown, args?: unknown, peer?: unknown) => Promise<unknown> }} api - validated raw boundary from `createHostApi`.
 * @param {{ token?: string; sameOriginGuard?: boolean; diagnostics?: DiagnosticLogger }} [options]
 * @param {string} [options.token] - local session token carriers check per request.
 * @param {boolean} [options.sameOriginGuard=true] - reject requests whose `Origin`
 *   header does not match `http://<Host>`. This is the transport's own CSRF defense
 *   for carriers without host admission (a local service that pins Host and checks a
 *   token). A route the host itself admits (a web-server route registered with
 *   `auth:'required'`) passes `false` so the handler never re-decides admission the
 *   host already made.
 * @returns {(req: object, res: object, peer?: object) => Promise<void>} dispatch
 *   handler. A carrier that admits requests itself passes the admitted peer as
 *   the trailing argument; the handler forwards it to the API untouched and
 *   never re-decides admission.
 */
export function createHttpHandler(
  api: {
    dispatchRaw: (method: unknown, args?: unknown, peer?: unknown) => Promise<unknown>;
  },
  {
    token,
    sameOriginGuard = true,
    diagnostics = () => {},
  }: { token?: string; sameOriginGuard?: boolean; diagnostics?: DiagnosticLogger } = {},
): (req: HttpRequest, res: HttpResponse, peer?: unknown) => Promise<void> {
  const emit: DiagnosticLogger = (event, fields) => {
    try {
      diagnostics(event, fields);
    } catch {}
  };
  let lastRejection = 0,
    rejected = 0;
  const rejectAuth = () => {
    rejected++;
    if (Date.now() - lastRejection >= 60000) {
      emit('request.failure', {
        level: 'warn',
        errorCode: 'FORBIDDEN',
        faultDomain: 'edge',
        outcome: 'rejected',
        count: Math.min(rejected, 86400000),
      });
      rejected = 0;
      lastRejection = Date.now();
    }
  };
  return async (req, res, peer) => {
    if (token && req.headers?.['x-cospace-token'] !== token) {
      rejectAuth();
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Invalid local session' } }));
      return;
    }
    if (
      sameOriginGuard &&
      req.headers?.origin &&
      req.headers.origin !== `http://${req.headers.host}`
    ) {
      rejectAuth();
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Cross-origin request denied' } }),
      );
      return;
    }
    if (req.url !== undefined && req.url !== COSPACE_API_PATH) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: '仅支持 POST' } }));
      return;
    }
    const suppliedId = req.headers?.['x-cospace-request-id'];
    const requestId = validRequestId(suppliedId) ? suppliedId : createId();
    const started = performance.now();
    let operation = 'other';
    let operationId;
    res.setHeader?.('x-cospace-request-id', requestId);
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        // Image paste/import carries base64 payloads through the same reviewed
        // contract. Ten MiB of bytes fits comfortably inside this envelope.
        if (size > 16 * 1024 * 1024)
          throw Object.assign(new Error('请求过大'), { code: 'LIMIT_EXCEEDED' });
        chunks.push(chunk);
      }
      const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !('method' in parsed) ||
        typeof parsed.method !== 'string'
      )
        throw Object.assign(new Error('无效请求'), { code: 'INVALID_INPUT' });
      let args: Record<string, unknown> = {};
      if ('args' in parsed) {
        if (!parsed.args || typeof parsed.args !== 'object' || Array.isArray(parsed.args)) {
          throw Object.assign(new Error('无效请求'), { code: 'INVALID_INPUT' });
        }
        args = Object.fromEntries(Object.entries(parsed.args));
      }
      operation = safeOperation(parsed.method);
      operationId = validRequestId(args.operationId) ? args.operationId : undefined;
      const result = await api.dispatchRaw(parsed.method, args, peer);
      const resultRecord = result && typeof result === 'object' ? result : null;
      const resultStatus =
        resultRecord && 'status' in resultRecord ? resultRecord.status : undefined;
      const conflicted = resultStatus === 'conflicted' || resultStatus === 'already_decided';
      emit('request.complete', {
        requestId,
        operationId,
        operation,
        outcome: conflicted ? 'rejected' : 'success',
        ...(conflicted ? { errorCode: 'DECISION_CONFLICT', faultDomain: 'core' } : {}),
        durationMs: Math.round(performance.now() - started),
      });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(JSON.stringify({ result }));
    } catch (error) {
      const errorCode = safeErrorCode(error);
      const faultDomain = safeFaultDomain(error, 'unknown');
      const errorFields =
        error !== null && typeof error === 'object'
          ? (error as { message?: unknown; details?: unknown })
          : {};
      emit('request.failure', {
        level: 'warn',
        requestId,
        operationId,
        operation,
        outcome: rejectedCodes.has(errorCode) ? 'rejected' : 'failure',
        errorCode,
        faultDomain,
        durationMs: Math.round(performance.now() - started),
      });
      res.writeHead(errorCode === 'FORBIDDEN' ? 403 : 400, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      });
      res.end(
        JSON.stringify({
          error: {
            code: errorCode,
            faultDomain,
            message: typeof errorFields.message === 'string' ? errorFields.message : '请求失败',
            details: errorFields.details,
          },
        }),
      );
    }
  };
}
