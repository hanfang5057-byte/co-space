import { dispatchReviewApi } from './review-api.ts';
export { dispatchReviewApi } from './review-api.ts';
export type { ReviewApiHandler, ReviewApiHandlers } from './review-api.ts';
export {
  fetchRemoteImageAsset,
  fetchRemoteImageAssetForHost,
  isUnsafeImageHost,
} from './remote-image.ts';
import { fetchRemoteImageAssetForHost } from './remote-image.ts';
import type { FetchImageAsset } from './review-api.ts';
import { assertReviewHostMethod, validateReviewApiArgs } from '@cospace/adapter-contract';
import { commentProcessingPrompt } from '@cospace/adapter-contract/prompts';
import { createId } from '@cospace/id';
import type { ReviewKernel } from '@cospace/review-core';
import type {
  ReviewApiMethod,
  ReviewApiRequestMap,
  ReviewApiResultMap,
} from '@cospace/adapter-contract';

interface HostDispatchArgs {
  locale?: string;
  operationId?: string;
  sessionId?: string;
  forceNew?: boolean;
  newSessionFrom?: string;
  docId?: string;
  commentIds?: string[];
}
interface SendCommentsArgs extends HostDispatchArgs {
  docId: string;
  commentIds: string[];
}
interface SendCommentsResult {
  requestId: string;
  status: string;
  sessionId?: string;
  createdSession?: boolean;
  workspace?: { workspaceId?: string | null; title?: string | null; path?: string | null };
}
interface SendOptions {
  sessionId?: string;
  forceNew: boolean;
  newSessionFrom?: string;
}
interface HostApiOptions {
  prompt?: (request: {
    requestId: string;
    sessionId: string;
    mode: 'queue';
    content: { type: 'text'; text: string }[];
  }) => Promise<{ accepted?: boolean }>;
  getUser?: (locale?: string, peer?: unknown) => Promise<unknown> | unknown;
  resolveTarget?: (input: {
    operationId: string;
    forceNew?: true;
    excludeSessionId?: string;
  }) => Promise<{
    sessionId?: string;
    created?: boolean;
    workspace?: { workspaceId?: string | null; title?: string | null; path?: string | null };
  }>;
  fetchImageAsset?: FetchImageAsset;
  kernel: ReviewKernel;
}
export interface HostApiDispatch {
  <K extends ReviewApiMethod>(
    method: K,
    ...args: ReviewApiRequestMap[K] extends Record<string, never>
      ? [args?: ReviewApiRequestMap[K], peer?: unknown]
      : [args: ReviewApiRequestMap[K], peer?: unknown]
  ): Promise<ReviewApiResultMap[K]>;
  (method: 'getUser', args?: HostDispatchArgs, peer?: unknown): Promise<unknown>;
  (method: 'sendComments', args: SendCommentsArgs, peer?: unknown): Promise<SendCommentsResult>;
}
export type HostApiRawDispatch = (
  method: unknown,
  args?: unknown,
  peer?: unknown,
) => Promise<unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function invalidHostInput(): never {
  throw Object.assign(new Error('Invalid host API arguments'), {
    code: 'INVALID_INPUT',
    faultDomain: 'edge',
  });
}

function parseHostArgs(value: unknown): HostDispatchArgs {
  if (value === undefined) return {};
  if (!isRecord(value)) return invalidHostInput();
  const args: HostDispatchArgs = {};
  if (value.locale !== undefined) {
    if (typeof value.locale !== 'string') return invalidHostInput();
    args.locale = value.locale;
  }
  if (value.operationId !== undefined) {
    if (typeof value.operationId !== 'string') return invalidHostInput();
    args.operationId = value.operationId;
  }
  if (value.sessionId !== undefined) {
    if (typeof value.sessionId !== 'string') return invalidHostInput();
    args.sessionId = value.sessionId;
  }
  if (value.forceNew !== undefined) {
    if (typeof value.forceNew !== 'boolean') return invalidHostInput();
    args.forceNew = value.forceNew;
  }
  if (value.newSessionFrom !== undefined) {
    if (typeof value.newSessionFrom !== 'string') return invalidHostInput();
    args.newSessionFrom = value.newSessionFrom;
  }
  if (value.docId !== undefined) {
    if (typeof value.docId !== 'string') return invalidHostInput();
    args.docId = value.docId;
  }
  if (value.commentIds !== undefined) {
    if (!Array.isArray(value.commentIds) || value.commentIds.some((id) => typeof id !== 'string'))
      return invalidHostInput();
    args.commentIds = value.commentIds;
  }
  return args;
}

/** Host-facing façade. All mutations share the document store used by the agent tools. */
export function createHostApi({
  prompt,
  getUser,
  resolveTarget,
  fetchImageAsset = fetchRemoteImageAssetForHost,
  kernel,
}: HostApiOptions) {
  if (!kernel) throw new TypeError('Host API requires the shared ReviewKernel');
  const review = kernel;
  // Requests that are still running, keyed by operation identity. A retry that
  // arrives before the first attempt settles must wait for that attempt instead
  // of starting a second host conversation.
  const inFlight = new Map<string, Promise<SendCommentsResult>>();
  // `peer` is the identity the carrier already admitted; it is opaque here and
  // only forwarded to readers that must respect it.

  const sendComments = async (
    operationId: string,
    docId: string,
    commentIds: string[],
    options: SendOptions,
    prompt: NonNullable<HostApiOptions['prompt']>,
  ): Promise<SendCommentsResult> => {
    // A retry of the same operation must reuse the conversation recorded by
    // the first attempt, not resolve a different recent conversation.
    const prior = await review.findSend(operationId);
    const requestedSessionId =
      prior?.sessionId || (options.sessionId ? options.sessionId : undefined);
    let target: {
      sessionId: string;
      created?: boolean;
      workspace?: { workspaceId?: string | null; title?: string | null; path?: string | null };
    };
    if (requestedSessionId) {
      target = { sessionId: requestedSessionId, created: false };
    } else {
      if (typeof resolveTarget !== 'function')
        throw Object.assign(new Error('当前对话发送能力不可用'), {
          code: 'SESSION_UNAVAILABLE',
        });
      const resolvedTarget = await resolveTarget({
        operationId,
        ...(options.forceNew ? { forceNew: true } : {}),
        ...(options.newSessionFrom ? { excludeSessionId: options.newSessionFrom } : {}),
      });
      if (!resolvedTarget?.sessionId)
        throw Object.assign(new Error('无法确定发送对话'), { code: 'SESSION_UNAVAILABLE' });
      target = { ...resolvedTarget, sessionId: resolvedTarget.sessionId };
    }
    const prepared = await review.prepareSend({
      docId,
      commentIds,
      sessionId: target.sessionId,
      operationId,
    });
    if (prepared.replay)
      return {
        requestId: operationId,
        status: prepared.status,
        sessionId: prepared.sessionId,
        createdSession: false,
      };
    // Only send the reference and explicit processing instruction. Comment
    // bodies remain in local storage and are read through space_document_read.
    const reference = `space:${encodeURIComponent(docId)}`;
    const text = commentProcessingPrompt(reference, commentIds);
    try {
      const receipt = await prompt({
        requestId: operationId,
        sessionId: target.sessionId,
        mode: 'queue',
        content: [{ type: 'text', text }],
      });
      if (receipt?.accepted !== true) throw new Error('宿主未确认接收');
      return {
        ...(await review.finishSend({ operationId, status: 'sent' })),
        sessionId: target.sessionId,
        createdSession: target.created === true,
        ...(target.workspace ? { workspace: target.workspace } : {}),
      };
    } catch {
      return {
        ...(await review.finishSend({
          operationId,
          status: 'unknown',
          // Host exception text may carry local paths or internal detail;
          // keep the recorded and user-visible reason generic.
          error: '发送结果未知',
        })),
        sessionId: target.sessionId,
        createdSession: target.created === true,
        ...(target.workspace ? { workspace: target.workspace } : {}),
      };
    }
  };

  const dispatchRaw: HostApiRawDispatch = async (method, args, peer) => {
    const hostMethod = assertReviewHostMethod(method);
    switch (hostMethod) {
      case 'getUser': {
        const parsed = parseHostArgs(args);
        // Account reads are optional: an installation without the account
        // plugin simply has no signed-in identity to show on comment cards.
        if (typeof getUser !== 'function') return null;
        // The requesting surface names its language so the Platform can localize
        // the profile payload; a host without locale support ignores the argument.
        try {
          return await getUser(parsed.locale, peer);
        } catch {
          return null;
        }
      }
      case 'sendComments': {
        const parsed = parseHostArgs(args);
        // Only an explicit UI action enters this method. Request IDs survive retries;
        // an uncertain outcome is never silently resent.
        if (typeof prompt !== 'function')
          throw Object.assign(new Error('当前对话发送能力不可用'), { code: 'SESSION_UNAVAILABLE' });
        const operationId = parsed.operationId || createId();
        if (!parsed.docId)
          throw Object.assign(new Error('文档 ID 无效'), { code: 'INVALID_INPUT' });
        const commentIds = parsed.commentIds ?? [];
        // Different inputs under one operation ID must reach the kernel and be
        // rejected there, so only identical retries share a promise.
        const key = [
          operationId,
          parsed.docId,
          ...commentIds,
          parsed.sessionId ?? '',
          parsed.forceNew === true ? 'new' : '',
          parsed.newSessionFrom ?? '',
        ].join('|');
        const running = inFlight.get(key);
        if (running) return running;
        const task = sendComments(
          operationId,
          parsed.docId,
          commentIds,
          {
            ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
            forceNew: parsed.forceNew === true,
            ...(parsed.newSessionFrom ? { newSessionFrom: parsed.newSessionFrom } : {}),
          },
          prompt,
        );
        inFlight.set(key, task);
        try {
          return await task;
        } finally {
          inFlight.delete(key);
        }
      }
      default: {
        const input = validateReviewApiArgs(hostMethod, args ?? {});
        return dispatchReviewApi(review, hostMethod, input, { fetchImageAsset });
      }
    }
  };

  async function dispatch<K extends ReviewApiMethod>(
    method: K,
    ...args: ReviewApiRequestMap[K] extends Record<string, never>
      ? [args?: ReviewApiRequestMap[K], peer?: unknown]
      : [args: ReviewApiRequestMap[K], peer?: unknown]
  ): Promise<ReviewApiResultMap[K]>;
  async function dispatch(
    method: 'getUser',
    args?: HostDispatchArgs,
    peer?: unknown,
  ): Promise<unknown>;
  async function dispatch(
    method: 'sendComments',
    args: SendCommentsArgs,
    peer?: unknown,
  ): Promise<SendCommentsResult>;
  async function dispatch(method: string, args: unknown = {}, peer?: unknown): Promise<unknown> {
    return dispatchRaw(method, args, peer);
  }

  return { dispatch, dispatchRaw, close() {} };
}
