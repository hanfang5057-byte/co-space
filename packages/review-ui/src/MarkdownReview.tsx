import type { DocumentLinkParser } from './markdown-link.ts';
import { useLayoutEffect, useMemo, useRef } from 'react';
import type { Suggestion } from '@cospace/review-core';
import { renderMarkdown } from './markdown.ts';

interface MarkdownReviewProps {
  /** Markdown source displayed by the read-only review surface. */
  markdown: string;
  parseDocumentLink?: DocumentLinkParser;
  /** Suggestions to annotate without changing the accepted source. */
  suggestions: Suggestion[];
  /** Accessible name for the rendered document. */
  label: string;
  /** Object URLs for managed local images, keyed by their Markdown reference. */
  assetUrls?: Readonly<Record<string, string>>;
  /** Called after the rendered DOM is ready for anchor measurement. */
  onRendered?(): void;
  /** Called after rendering so the host can restore the document scroll. */
  onReady?(): void;
}

/** Render the read-only review surface with Markdown-it and inline suggestions. */
export function MarkdownReview({
  markdown,
  parseDocumentLink,
  suggestions,
  label,
  assetUrls,
  onRendered,
  onReady,
}: MarkdownReviewProps) {
  const html = useMemo(
    () => renderMarkdown(markdown, suggestions, parseDocumentLink, assetUrls),
    [markdown, suggestions, parseDocumentLink, assetUrls],
  );
  const callbacksRef = useRef({ onRendered, onReady });
  callbacksRef.current = { onRendered, onReady };

  useLayoutEffect(() => {
    callbacksRef.current.onRendered?.();
    callbacksRef.current.onReady?.();
  }, [html]);

  return (
    <div className="space-markdown-review" aria-label={label}>
      <div className="space-markdown-review-content" dangerouslySetInnerHTML={{ __html: html }} />
    </div>
  );
}
