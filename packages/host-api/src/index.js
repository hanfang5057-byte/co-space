import { dispatchReviewApi } from '@cospace/review-core';
import { assertReviewHostMethod } from '@cospace/adapter-contract';
import { commentProcessingPrompt } from '@cospace/adapter-contract/prompts';

const randomUUID = () => globalThis.crypto?.randomUUID?.() || (() => { throw Object.assign(new Error('Secure operation IDs are unavailable'), { code: 'INTERNAL_ERROR', faultDomain: 'external' }); })();

/** Host-facing façade. All mutations share the document store used by the agent tools. */
export function createHostApi({ prompt, getUser, resolveTarget, kernel }) {
  if (!kernel) throw new TypeError('Host API requires the shared ReviewKernel');
  const review = kernel;
  // `peer` is the identity the carrier already admitted; it is opaque here and
  // only forwarded to readers that must respect it.
  const dispatch = async (method, args = {}, peer) => {
    assertReviewHostMethod(method);
    switch (method) {
      case 'getUser': {
        // Account reads are optional: an installation without the account
        // plugin simply has no signed-in identity to show on comment cards.
        if (typeof getUser !== 'function') return null;
        // The requesting surface names its language so the Platform can localize
        // the profile payload; a host without locale support ignores the argument.
        try { return await getUser(args.locale, peer); } catch { return null; }
      }
      case 'sendComments': {
        // Only an explicit UI action enters this method. Request IDs survive retries;
        // an uncertain outcome is never silently resent.
        if (typeof prompt !== 'function') throw Object.assign(new Error('当前对话发送能力不可用'), {code:'SESSION_UNAVAILABLE'});
        const operationId = args.operationId || randomUUID();
        // A retry of the same operation must reuse the conversation recorded by
        // the first attempt, not resolve a different recent conversation.
        const prior = await review.findSend(operationId);
        const requestedSessionId = prior?.sessionId || (typeof args.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : undefined);
        let target;
        if (requestedSessionId) {
          target = { sessionId: requestedSessionId, created: false };
        } else {
          if (typeof resolveTarget !== 'function') throw Object.assign(new Error('当前对话发送能力不可用'), {code:'SESSION_UNAVAILABLE'});
          target = await resolveTarget({ operationId, ...(args.forceNew === true ? { forceNew: true } : {}), ...(args.newSessionFrom ? { excludeSessionId: args.newSessionFrom } : {}) });
          if (!target?.sessionId) throw Object.assign(new Error('无法确定发送对话'), {code:'SESSION_UNAVAILABLE'});
        }
        const prepared = await review.prepareSend({ ...args, sessionId: target.sessionId, operationId });
        if (prepared.replay) return {requestId:operationId,status:prepared.status,sessionId:target.sessionId,createdSession:false};
        // Only send the reference and explicit processing instruction. Comment
        // bodies remain in local storage and are read through space_document_read.
        const reference = `space:${encodeURIComponent(args.docId)}`;
        const text = commentProcessingPrompt(reference, prepared.comments.map(comment => comment.id));
        try {
          const receipt = await prompt({ requestId: operationId, sessionId: target.sessionId, mode:'queue', content:[{type:'text',text}] });
          if (receipt?.accepted !== true) throw new Error('宿主未确认接收');
          return {
            ...(await review.finishSend({operationId,status:'sent'})),
            sessionId:target.sessionId,
            createdSession:target.created === true,
            ...(target.workspace ? {workspace:target.workspace} : {}),
          };
        } catch (error) {
          return {
            ...(await review.finishSend({operationId,status:'unknown',error:error?.message || '发送结果未知'})),
            sessionId:target.sessionId,
            createdSession:target.created === true,
            ...(target.workspace ? {workspace:target.workspace} : {}),
          };
        }
      }
      default: return dispatchReviewApi(review, method, args);
    }
  };
  return { dispatch, close() {} };
}
