/** Stable, host-neutral request and change-feed contract used by review-ui. */
import {
  REVIEW_API_METHODS,
  REVIEW_CHANGE_EVENT_TYPES,
  isReviewApiMethod,
  parseReviewApiRequest,
  parseReviewApiResult,
  parseReviewChangeEvent,
  type ReviewApiMethod,
  type ReviewApiRequestMap,
  type ReviewApiResultMap,
  type ReviewChangeEvent,
} from './review-api-schema.ts';

export {
  REVIEW_API_METHODS,
  REVIEW_CHANGE_EVENT_TYPES,
  isReviewApiMethod,
  parseReviewApiRequest,
  parseReviewApiResult,
  parseReviewChangeEvent,
};
export type {
  ReviewApiMethod,
  ReviewApiRequestMap,
  ReviewApiResultMap,
  ReviewChangeEvent,
  ReviewChangeEventType,
  ReviewCommentResult,
  ReviewComment,
  ReviewDocument,
  ReviewSuggestion,
  ReviewDocumentSummary,
  ReviewInstructions,
  ReviewImageAsset,
  ReviewTreeSnapshot,
} from './review-api-schema.ts';

export const REVIEW_API_VERSION = 1;

export const REVIEW_HOST_EXTENSION_METHODS = Object.freeze(['getUser', 'sendComments']);
const hostMethods: ReadonlySet<string> = new Set(REVIEW_HOST_EXTENSION_METHODS);
export function isReviewHostExtensionMethod(method: unknown): method is 'getUser' | 'sendComments' {
  return typeof method === 'string' && hostMethods.has(method);
}

export function assertReviewHostMethod(
  method: unknown,
): ReviewApiMethod | 'getUser' | 'sendComments' {
  if (isReviewApiMethod(method) || isReviewHostExtensionMethod(method)) return method;
  return assertReviewApiMethod(method);
}

export function assertReviewApiMethod(method: unknown): ReviewApiMethod {
  if (!isReviewApiMethod(method)) {
    const safeMethod =
      typeof method === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(method) ? method : null;
    throw Object.assign(new Error('Unsupported Review API method'), {
      code: 'METHOD_NOT_FOUND',
      faultDomain: 'edge',
      ...(safeMethod ? { details: { method: safeMethod } } : {}),
    });
  }
  return method;
}

/** Return a validated event or null; malformed host events never reach shared UI. */
export function validateReviewChangeEvent(event: unknown): ReviewChangeEvent | null {
  return parseReviewChangeEvent(event);
}

export function validateReviewApiArgs<K extends ReviewApiMethod>(
  method: K,
  args: unknown,
): ReviewApiRequestMap[K] {
  assertReviewApiMethod(method);
  try {
    return parseReviewApiRequest(method, args);
  } catch {
    throw Object.assign(new Error('Review API arguments do not match the method contract'), {
      code: 'INVALID_INPUT',
      faultDomain: 'edge',
    });
  }
}

export function validateReviewApiResult<K extends ReviewApiMethod>(
  method: K,
  result: unknown,
): ReviewApiResultMap[K] {
  assertReviewApiMethod(method);
  try {
    return parseReviewApiResult(method, result);
  } catch {
    throw Object.assign(new Error('Review API response does not match the method contract'), {
      code: 'INVALID_RESPONSE',
      faultDomain: 'edge',
    });
  }
}

export interface ReviewApi {
  readonly version: 1;
  request<K extends ReviewApiMethod>(
    method: K,
    args: ReviewApiRequestMap[K],
    options?: { signal?: AbortSignal },
  ): Promise<ReviewApiResultMap[K]>;
  subscribeChanges?(
    listener: (event: ReviewChangeEvent) => void,
    onStatus?: (state: 'idle' | 'connecting' | 'connected' | 'disconnected') => void,
  ): () => void;
}

/**
 * Build the one Review API surface supplied to a shared review page.
 * Host adapters own transport/auth/lifecycle; calls and event shapes follow this contract.
 */
export function createReviewApi({
  request,
  subscribeChanges,
}: {
  request: <K extends ReviewApiMethod>(
    method: K,
    args: ReviewApiRequestMap[K],
    options?: { signal?: AbortSignal },
  ) => Promise<ReviewApiResultMap[K]>;
  subscribeChanges?: (
    listener: (event: ReviewChangeEvent) => void,
    onStatus?: (state: 'idle' | 'connecting' | 'connected' | 'disconnected') => void,
  ) => () => void;
}): ReviewApi {
  if (typeof request !== 'function') throw new TypeError('Review API requires a request function');
  return Object.freeze({
    version: REVIEW_API_VERSION,
    async request<K extends ReviewApiMethod>(
      method: K,
      args: ReviewApiRequestMap[K],
      options?: { signal?: AbortSignal },
    ): Promise<ReviewApiResultMap[K]> {
      const input = validateReviewApiArgs(method, args);
      return validateReviewApiResult(method, await request(method, input, options));
    },
    ...(typeof subscribeChanges === 'function'
      ? {
          subscribeChanges(
            listener: (event: ReviewChangeEvent) => void,
            onStatus?: (state: 'idle' | 'connecting' | 'connected' | 'disconnected') => void,
          ) {
            if (typeof listener !== 'function')
              throw new TypeError('Review API change listener must be a function');
            return subscribeChanges((event) => {
              const valid = validateReviewChangeEvent(event);
              if (valid) listener(valid);
            }, onStatus);
          },
        }
      : {}),
  });
}
