/**
 * Document loading for the review surfaces.
 *
 * Owns the loaded document, its comments, the reload sequence and the revision
 * watermark that keeps an older response from overwriting a newer one. The edit
 * session and the caller's UI state are notified through callbacks so this hook
 * has no dependency on either.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReviewComment, ReviewDocument } from '@cospace/adapter-contract';

export interface DocumentSessionOptions {
  docId: string | null;
  /** Read one document; the surface supplies the transport. */
  readDocument: (input: { docId: string }) => Promise<ReviewDocument | null | undefined>;
  /** Called after a response was accepted, before the state update commits. */
  onLoaded: (id: string, document: ReviewDocument | null | undefined) => void;
  /** Called when the loaded content or version changed, so drafts can be dropped. */
  onContentChanged: () => void;
  /** Remember a loaded title for the document list; the caller owns the cache. */
  rememberTitle?: (id: string, title: string) => void;
}

export function useDocumentSession(options: DocumentSessionOptions) {
  const { docId, readDocument, onLoaded, onContentChanged, rememberTitle } = options;
  const [doc, setDoc] = useState<ReviewDocument | null>(null);
  const [comments, setComments] = useState<ReviewComment[]>([]);
  const loadSequence = useRef(0);
  const snapshot = useRef<{
    signature: string;
    content?: string;
    version?: number | string;
  } | null>(null);
  const revisionRef = useRef<number | null>(null);
  // Several actions reload from their `finally`; a result for a document the
  // user already left must never replace the one on screen.
  const activeDocIdRef = useRef<string | null>(docId);
  activeDocIdRef.current = docId;
  const callbacks = useRef({ onLoaded, onContentChanged, rememberTitle });
  callbacks.current = { onLoaded, onContentChanged, rememberTitle };
  // Inline closures change identity on every render; keeping the reader in a ref
  // keeps `reload` stable so the surface effect does not re-run forever.
  const reader = useRef(readDocument);
  reader.current = readDocument;

  const reload = useCallback(async (id: string) => {
    const sequence = ++loadSequence.current;
    const next = await reader.current({ docId: id });
    if (sequence !== loadSequence.current) return;
    if (activeDocIdRef.current !== id) return null;
    if (
      next &&
      revisionRef.current !== null &&
      Number.isInteger(next.revision) &&
      next.revision! < revisionRef.current
    )
      return null;
    revisionRef.current = next && Number.isInteger(next.revision) ? (next.revision ?? null) : null;
    callbacks.current.onLoaded(id, next);
    const nextComments = next?.comments || [];
    const signature = JSON.stringify(next);
    const contentChanged =
      !snapshot.current ||
      snapshot.current.content !== next?.content ||
      snapshot.current.version !== next?.version;
    if (snapshot.current?.signature !== signature) {
      setDoc(next ?? null);
      setComments(nextComments);
    }
    snapshot.current = { signature, content: next?.content, version: next?.version };
    if (contentChanged) callbacks.current.onContentChanged();
    if (next?.title) callbacks.current.rememberTitle?.(id, next.title);
    return next;
  }, []);

  /**
   * Adopt a snapshot a mutation already returned, without another read.
   *
   * The revision is published before React renders so the matching change event
   * is deduplicated; an older snapshot is ignored.
   */
  const publish = useCallback(
    (next: ReviewDocument) => {
      if (!Number.isInteger(next.revision)) return false;
      const revision = next.revision ?? 0;
      if (revisionRef.current !== null && revision < revisionRef.current) return false;
      revisionRef.current = revision;
      const nextComments = next.comments || comments;
      const signature = JSON.stringify(next);
      const contentChanged =
        !snapshot.current ||
        snapshot.current.content !== next.content ||
        snapshot.current.version !== next.version;
      setDoc(next);
      setComments(nextComments);
      snapshot.current = { signature, content: next.content, version: next.version };
      if (contentChanged) callbacks.current.onContentChanged();
      if (next.title) callbacks.current.rememberTitle?.(next.id, next.title);
      return true;
    },
    [comments],
  );

  // A response that lands after unmount must not update a dead surface.
  useEffect(
    () => () => {
      loadSequence.current += 1;
    },
    [],
  );

  /** Forget the current document; the next `reload` starts from scratch. */
  const reset = useCallback((dropPending = false) => {
    if (dropPending) loadSequence.current += 1;
    snapshot.current = null;
    setDoc(null);
    setComments([]);
  }, []);

  return { doc, setDoc, comments, setComments, reload, revisionRef, reset, publish };
}
