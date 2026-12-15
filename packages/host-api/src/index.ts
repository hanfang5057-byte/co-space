import { dispatchReviewApi } from './review-api.ts';
export { dispatchReviewApi } from './review-api.ts';
import { assertReviewHostMethod } from '@cospace/adapter-contract';
import { commentProcessingPrompt } from '@cospace/adapter-contract/prompts';
import { createId } from '@cospace/id';
import type { ReviewKernel } from '@cospace/review-core';
import type {
  ReviewApiMethod,
  ReviewApiRequestMap,
  ReviewApiResultMap,
} from '@cospace/adapter-contract';

type HostDispatchArgs = {
  locale?: string;
  operationId?: string;
  sessionId?: string;
  forceNew?: boolean;
  newSessionFrom?: string;
  docId?: string;
  commentIds?: string[];
} & Record<string, unknown>;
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
  (
    method: 'sendComments',
    args: HostDispatchArgs,
    peer?: unknown,
  ): Promise<{
    requestId: string;
    status: string;
    sessionId?: string;
    createdSession?: boolean;
    workspace?: { workspaceId?: string | null; title?: string | null; path?: string | null };
  }>;
}

/** Host-facing façade. All mutations share the document store used by the agent tools. */
export function createHostApi({ prompt, getUser, resolveTarget, kernel }: HostApiOptions) {
  if (!kernel) throw new TypeError('Host API requires the shared ReviewKernel');
  const review = kernel;
  // Requests that are still running, keyed by operation identity. A retry that
  // arrives before the first attempt settles must wait for that attempt instead
  // of starting a second host conversation.
  const inFlight = new Map<string, Promise<unknown>>();
  // `peer` is the identity the carrier already admitted; it is opaque here and
  // only forwarded to readers that must respect it.

  const sendComments = async (
    operationId: string,
    docId: string,
    commentIds: string[],
    args: HostDispatchArgs,
    prompt: NonNullable<HostApiOptions['prompt']>,
  ) => {
    // A retry of the same operation must reuse the conversation recorded by
    // the first attempt, not resolve a different recent conversation.
    const prior = await review.findSend(operationId);
    const requestedSessionId =
      prior?.sessionId ||
      (typeof args.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : undefined);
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
        ...(args.forceNew === true ? { forceNew: true } : {}),
        ...(args.newSessionFrom ? { excludeSessionId: args.newSessionFrom } : {}),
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

  const dispatch = async (method: string, args: HostDispatchArgs = {}, peer?: unknown) => {
    const hostMethod = assertReviewHostMethod(method);
    switch (hostMethod) {
      case 'getUser': {
        // Account reads are optional: an installation without the account
        // plugin simply has no signed-in identity to show on comment cards.
        if (typeof getUser !== 'function') return null;
        // The requesting surface names its language so the Platform can localize
        // the profile payload; a host without locale support ignores the argument.
        try {
          return await getUser(args.locale, peer);
        } catch {
          return null;
        }
      }
      case 'sendComments': {
        // Only an explicit UI action enters this method. Request IDs survive retries;
        // an uncertain outcome is never silently resent.
        if (typeof prompt !== 'function')
          throw Object.assign(new Error('当前对话发送能力不可用'), { code: 'SESSION_UNAVAILABLE' });
        const operationId = args.operationId || createId();
        if (typeof args.docId !== 'string' || !args.docId)
          throw Object.assign(new Error('文档 ID 无效'), { code: 'INVALID_INPUT' });
        // Different inputs under one operation ID must reach the kernel and be
        // rejected there, so only identical retries share a promise.
        const key = [
          operationId,
          args.docId,
          ...(args.commentIds ?? []),
          args.sessionId ?? '',
          args.forceNew === true ? 'new' : '',
          args.newSessionFrom ?? '',
        ].join('|');
        const running = inFlight.get(key);
        if (running) return running;
        const task = sendComments(operationId, args.docId, args.commentIds ?? [], args, prompt);
        inFlight.set(key, task);
        try {
          return await task;
        } finally {
          inFlight.delete(key);
        }
      }
      default:
        return dispatchReviewApi(review, hostMethod, args);
    }
  };
  return { dispatch: dispatch as unknown as HostApiDispatch, close() {} };
}
