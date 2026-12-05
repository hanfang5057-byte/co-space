import { randomUUID } from 'node:crypto';
import { commentProcessingPrompt } from '@cospace/adapter-contract/prompts';
function documentWithTitle(title) {
  const value = title.trim().slice(0, 100);
  return `# ${value}\n\n\n`;
}

/** Host-facing façade. All mutations share the document store used by the agent tools. */
export function createHostApi({ prompt, getUser, resolveTarget, service, space, collaboration, markInterrupted = true }) {
  if (!space || !collaboration) throw new TypeError('Host API requires shared space and collaboration services');
  if (markInterrupted) space.markInterruptedUnknown();
  // `peer` is the identity the carrier already admitted; it is opaque here and
  // only forwarded to readers that must respect it.
  const dispatch = async (method, args = {}, peer) => {
    switch (method) {
      case 'listSpaces': return space.listSpaces();
      case 'listDocuments': return space.listDocuments();
      case 'getTreeSnapshot': return space.getTreeSnapshot();
      case 'createFolder': return space.createFolder(args);
      case 'moveNode': return space.moveNode(args);
      case 'deleteFolder': return space.deleteFolder(args);
      case 'renameFolder': return space.renameFolder(args);
      case 'getDocumentSummaries': return space.getDocumentSummaries();
      case 'createDocument': {
        // The caller's operation id also names the document, so a retried
        // creation replays its stored result instead of adding another file.
        const operationId = typeof args.operationId === 'string' && args.operationId ? args.operationId : randomUUID();
        const title = typeof args.title === 'string' ? args.title.trim() : '';
        if (!title) throw Object.assign(new Error('Title required'), { code: 'INVALID_INPUT' });
        return space.createDocument({ id: `doc-${operationId}`.slice(0, 200), content: documentWithTitle(title), operationId, parentId:args.parentId??null, baseTreeRevision:args.baseTreeRevision });
      }
      case 'readDocument': return space.readDocument(args.docId);
      case 'readCollaboration': return collaboration.readInstructions(args.docId);
      case 'saveInstructions': return collaboration.saveInstructions(args);
      case 'deleteDocument': {
        return space.deleteDocument(args.docId);
      }
      case 'decide': return space.decide(args);
      case 'updateDocument': return space.updateContent(args);
      case 'listComments': return space.listComments(args.docId);
      case 'createComment': return space.createComment(args);
      case 'deleteComment': return space.deleteComment(args);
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
        const prior = space.findSend(operationId);
        const requestedSessionId = prior?.sessionId || (typeof args.sessionId === 'string' && args.sessionId !== '' ? args.sessionId : undefined);
        let target;
        if (requestedSessionId) {
          target = { sessionId: requestedSessionId, created: false };
        } else {
          if (typeof resolveTarget !== 'function') throw Object.assign(new Error('当前对话发送能力不可用'), {code:'SESSION_UNAVAILABLE'});
          target = await resolveTarget({ operationId, ...(args.forceNew === true ? { forceNew: true } : {}), ...(args.newSessionFrom ? { excludeSessionId: args.newSessionFrom } : {}) });
          if (!target?.sessionId) throw Object.assign(new Error('无法确定发送对话'), {code:'SESSION_UNAVAILABLE'});
        }
        const prepared = space.prepareSend({ ...args, sessionId: target.sessionId, operationId });
        if (prepared.replay) return {requestId:operationId,status:prepared.status,sessionId:target.sessionId,createdSession:false};
        // Only send the reference and explicit processing instruction. Comment
        // bodies remain in local storage and are read through space_document_read.
        const reference = `space:${encodeURIComponent(args.docId)}`;
        const text = commentProcessingPrompt(reference, prepared.comments.map(comment => comment.id));
        try {
          const receipt = await prompt({ requestId: operationId, sessionId: target.sessionId, mode:'queue', content:[{type:'text',text}] });
          if (receipt?.accepted !== true) throw new Error('宿主未确认接收');
          return {
            ...space.finishSend({operationId,status:'sent'}),
            sessionId:target.sessionId,
            createdSession:target.created === true,
            ...(target.workspace ? {workspace:target.workspace} : {}),
          };
        } catch (error) {
          return {
            ...space.finishSend({operationId,status:'unknown',error:error?.message || '发送结果未知'}),
            sessionId:target.sessionId,
            createdSession:target.created === true,
            ...(target.workspace ? {workspace:target.workspace} : {}),
          };
        }
      }
      // Optional local-service management. A host that owns a daemon exposes
      // it here so the review page can show a stale-version state and ask for
      // an explicit restart; other hosts leave these methods unregistered.
      case 'getServiceStatus': {
        if (typeof service?.status !== 'function') throw Object.assign(new Error('未知操作'), { code: 'METHOD_NOT_FOUND', details: { method: 'getServiceStatus' } });
        return service.status();
      }
      case 'restartService': {
        if (typeof service?.restart !== 'function') throw Object.assign(new Error('未知操作'), { code: 'METHOD_NOT_FOUND', details: { method: 'restartService' } });
        return service.restart(args.operationId);
      }
      case 'upgradeService': {
        if (typeof service?.upgrade !== 'function') throw Object.assign(new Error('未知操作'), { code: 'METHOD_NOT_FOUND', details: { method: 'upgradeService' } });
        return service.upgrade(args.operationId);
      }
      default: {
        // Name the rejected method so a stale host (an older plugin still loaded
        // in memory) is diagnosable without the request body. The value is
        // re-validated, never echoed from arbitrary input.
        const requested = typeof method === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(method) ? method : null;
        throw Object.assign(new Error('未知操作'), { code: 'METHOD_NOT_FOUND', details: requested ? { method: requested } : undefined });
      }
    }
  };
  return { dispatch, space, collaboration, close() {} };
}
