import { useLayoutEffect, useRef } from 'react';
import type { Suggestion } from '../../review-core/src/model.ts';
import { renderMarkdown } from './markdown.ts';

interface MarkdownReviewProps {
  /** Markdown source displayed by the read-only review surface. */
  markdown: string;
  /** Suggestions to annotate without changing the accepted source. */
  suggestions: Suggestion[];
  /** Accessible name for the rendered document. */
  label: string;
  /** Called after the rendered DOM is ready for anchor measurement. */
  onRendered?(): void;
  /** Called after rendering so the host can restore the document scroll. */
  onReady?(): void;
}

/** Render the read-only review surface with Markdown-it and inline suggestions. */
export function MarkdownReview({
  markdown,
  suggestions,
  label,
  onRendered,
  onReady,
}: MarkdownReviewProps) {
  const html = renderMarkdown(markdown, suggestions);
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
