/**
 * Comment sending for the review surfaces.
 *
 * One send operation owns the conversation prompt until it settles: the dialog
 * closes on the first click and the toolbar button only re-renders as disabled
 * afterwards, so a second click would otherwise ask the Agent to process the same
 * comments twice. The hook also owns the copy fallback and the capability gates,
 * which used to live inline in a four-thousand-line component.
 */
import { useRef } from 'react';
import type { AdapterBridge } from '../../adapter-contract/src/index.ts';
import { supportsCapability } from '../../adapter-contract/src/index.ts';
import type { ReviewComment, ReviewDocument } from '@cospace/adapter-contract';

/** The adapter slice comment sending needs. */
export type ReviewSendAdapter = Pick<AdapterBridge, 'conversation' | 'clipboard' | 'capabilities'>;

type Translator = (key: string, vars?: Record<string, string | number>) => string;
type Perform = <T>(
  fn: () => Promise<T>,
  options?: { inline?: boolean; silent?: boolean },
) => Promise<T | null>;

export interface CommentSendingOptions {
  docId: string | null;
  sessionId: string | null;
  comments: ReviewComment[];
  adapter: ReviewSendAdapter | null;
  perform: Perform;
  reload: (docId: string) => Promise<ReviewDocument | null | undefined>;
  requestId: () => string;
  t: Translator;
  setActiveComment: (id: string | null) => void;
  setMessage: (text: string) => void;
  setError: (text: string) => void;
  /** Render an unexpected failure with the surface's current translator. */
  formatError: (error: unknown) => string;
}

export function useCommentSending(options: CommentSendingOptions) {
  const { docId, sessionId, comments, adapter, perform, reload, requestId, t } = options;
  const { setActiveComment, setMessage, setError, formatError } = options;
  const sendTarget = adapter?.conversation || null;
  const sendingRef = useRef(false);
  const canCopy =
    supportsCapability(adapter?.capabilities, 'clipboard.write') &&
    typeof adapter?.clipboard?.writeText === 'function';
  const canSend = supportsCapability(adapter?.capabilities, 'conversation.send');
  const canCreate =
    supportsCapability(adapter?.capabilities, 'conversation.create') &&
    sendTarget?.canCreate === true;
  const send = (
    mode: 'current' | 'new' | 'copy' | 'unavailable' = sessionId && canSend
      ? 'current'
      : canCreate
        ? 'new'
        : canCopy
          ? 'copy'
          : 'unavailable',
  ) => {
    // The dialog closes before React re-renders the disabled send button, so a
    // double click can reach this twice. The first call owns the operation until
    // it settles, which also keeps the prompt count at one.
    if (sendingRef.current) return Promise.resolve(null);
    sendingRef.current = true;
    return perform(async () => {
      if (!docId) throw Object.assign(new Error(t('send.none')), { code: 'DOCUMENT_NOT_FOUND' });
      // Unknown results are retryable only through this explicit action; the
      // caller confirms it in the send dialog.
      const ids = comments
        .filter((item) => ['pending', 'failed', 'unknown'].includes(item.status))
        .map((item) => item.id);
      if (!ids.length) throw Error(t('send.none'));
      if (mode === 'copy') {
        if (!canCopy)
          throw Object.assign(new Error(t('send.clipboardUnavailable')), {
            code: 'CLIPBOARD_UNAVAILABLE',
          });
        if (typeof adapter?.clipboard?.writeText !== 'function')
          throw Object.assign(new Error(t('send.clipboardUnavailable')), {
            code: 'CLIPBOARD_UNAVAILABLE',
          });
        const text = t('send.commentProcessingPrompt', {
          documentReference: `space:${encodeURIComponent(docId)}`,
          commentIds: JSON.stringify(ids),
        });
        await adapter.clipboard.writeText(text);
        setMessage(t('send.copied'));
        setActiveComment(null);
        return { copied: true };
      }
      if (mode !== 'current' && mode !== 'new')
        throw Object.assign(new Error(t('send.createUnavailable')), {
          code: 'SESSION_UNAVAILABLE',
        });
      if (!canSend)
        throw Object.assign(new Error(t('send.createUnavailable')), {
          code: 'SESSION_UNAVAILABLE',
        });
      // The current conversation wins. Without one, the Host resolves the most
      // recent workspace (creating a default one when necessary), creates or
      // reuses a Session, and returns the exact identity it used. The client only
      // opens that identity, so creation and retry cannot disagree.
      if (mode === 'current' && !sessionId)
        throw Object.assign(new Error(t('send.noSession')), { code: 'SESSION_UNAVAILABLE' });
      if (mode === 'new' && !canCreate)
        throw Object.assign(new Error(t('send.createUnavailable')), {
          code: 'SESSION_UNAVAILABLE',
        });
      const targetSessionId = mode === 'current' ? sessionId : undefined;
      try {
        if (typeof sendTarget?.send !== 'function')
          throw Object.assign(new Error(t('send.createUnavailable')), {
            code: 'SESSION_UNAVAILABLE',
          });
        const result = await sendTarget.send({
          intent: 'process-comments',
          documentId: docId,
          commentIds: ids,
          ...(targetSessionId
            ? { conversationId: targetSessionId }
            : {
                createConversation: true,
                ...(sessionId ? { excludeConversationId: sessionId } : {}),
              }),
          requestId: requestId(),
        });
        if (
          !targetSessionId &&
          result?.createdConversation &&
          result.conversationId &&
          typeof sendTarget?.open === 'function'
        )
          void Promise.resolve(sendTarget.open(result.conversationId)).catch((error: unknown) => {
            setError(formatError(error));
          });
        return result;
      } finally {
        await reload(docId);
        setActiveComment(null);
      }
    }).finally(() => {
      sendingRef.current = false;
    });
  };
  return { send, canCopy, canSend, canCreate };
}
