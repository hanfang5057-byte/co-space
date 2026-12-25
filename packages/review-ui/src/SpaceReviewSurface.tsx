import { restoreModeScroll as restoreViewport } from './mode-scroll.ts';
import { classifyLink } from './markdown-link.ts';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import { errorText, defaultT } from './locale.ts';
import { EditorFloats } from './EditorFloats.tsx';
import { EditorToolbar } from './EditorToolbar.tsx';
import { MarkdownEditor } from './markdown-editor.tsx';
import { MarkdownReview } from './MarkdownReview.tsx';
import { previewMarkdownSource } from './markdown.ts';
import { DocumentOutline } from './DocumentOutline.tsx';
import { DocumentWordCount } from './DocumentWordCount.tsx';
import { extractDocumentOutline, extractRenderedDocumentOutline } from './document-outline.ts';
import type { DocumentOutlineHeading } from './document-outline.ts';
import { countDocumentWords } from './document-stats.ts';
import { ImageAssetClient, prefetchImageAssets } from './image-assets.ts';
import {
  collectImageAssetReferences,
  collectReviewImageAssetReferences,
} from './markdown-images.ts';
import { measureAnnotationRail } from './annotation-layout.ts';
import type { AnnotationItem, RailLayout, RectBox } from './annotation-layout.ts';
import {
  capturePreviewSelection,
  rangeRects,
  readSourceSpans,
  sourceOffsetAtDomPoint,
  sourceRangeToDom,
  scrollToSourceOffset,
} from './markdown-dom.ts';
import { useCurrentUser } from './current-user.ts';
import { hoverPreviewPosition } from './hover-preview.ts';
import { SpaceDialog } from './SpaceDialog.tsx';
import { copyTextWithFallback } from './DocumentActions.tsx';
import type { ReviewController } from './use-space-review.ts';
import type { SpaceAdapter } from './space-adapter.ts';
import type { Translator } from './locale.ts';
import { commentRange } from './review-comments.ts';
import { CommentBalloon, SuggestionBalloon } from './ReviewAnnotations.tsx';
import { CommentIcon } from './ReviewControls.tsx';

interface ReviewSurfaceProps {
  review: ReviewController;
  user?: ReturnType<typeof useCurrentUser> | null;
  adapter?: SpaceAdapter;
  t?: Translator;
  dockEditorToolbar?: boolean;
  draftOptions?: React.ReactNode;
  readOnly?: boolean;
  outlineOpen?: boolean;
  onOutlineClose?: () => void;
}

/**
 * The paper and one Word-style annotation rail. Suggestions and comments share
 * the same margin cards, ordered by source position, and the document keeps
 * a minimum width instead of switching to a narrow stacked layout.
 * @param {object} props - review controller, signed-in author, and translator.
 * @returns {React.ReactElement} the scrollable document body and its annotation rail.
 */
export function SpaceReviewSurface({
  review,
  user = null,
  adapter,
  t = defaultT,
  dockEditorToolbar = false,
  draftOptions = null,
  readOnly = false,
  outlineOpen = false,
  onOutlineClose = () => {},
}: ReviewSurfaceProps) {
  const [composerOpen, setComposerOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [discardError, setDiscardError] = useState('');
  const [draftCopyState, setDraftCopyState] = useState<'copied' | 'failed' | ''>('');
  const [resizeTick, setResizeTick] = useState(0);
  const [renderedOutline, setRenderedOutline] = useState<DocumentOutlineHeading[]>([]);
  const [hoverPreview, setHoverPreview] = useState<{
    key: string;
    left: number;
    top: number;
  } | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [layout, setLayout] = useState<RailLayout>({
    positions: {},
    lines: [],
    highlights: [],
    height: 0,
    minHeight: 0,
  });
  const [activeHeadingIndex, setActiveHeadingIndex] = useState(-1);
  const [outlineDocked, setOutlineDocked] = useState(false);
  const [outlineOverlayStyle, setOutlineOverlayStyle] = useState<React.CSSProperties | undefined>(
    undefined,
  );
  const [assetVersion, setAssetVersion] = useState(0);
  const commentFieldId = useId(),
    commentTitleId = useId(),
    commentHintId = useId(),
    editSaveErrorTitleId = useId(),
    textareaRef = useRef<HTMLTextAreaElement | null>(null),
    scrollRef = useRef<HTMLElement | null>(null),
    stageRef = useRef<HTMLDivElement | null>(null),
    railRef = useRef<HTMLElement | null>(null),
    fabRef = useRef<HTMLButtonElement | null>(null),
    [toolbar, setToolbar] = useState<Omit<React.ComponentProps<typeof EditorToolbar>, 't'> | null>(
      null,
    );
  // Both measure the selected range: `fabPosition` also remembers which range it
  // was measured for, and `selectionHints` is re-derived while the dialog is open.
  const [fabPosition, setFabPosition] = useState<{
    from: number;
    to: number;
    left: number;
    top: number;
  } | null>(null);
  const [selectionHints, setSelectionHints] = useState<RectBox[] | null>(null);
  const {
    doc,
    comments,
    active,
    setActive,
    activeComment,
    setActiveComment,
    draft,
    setDraft,
    selection,
    setSelection,
    zoom,
    busy,
    message,
    setMessage,
    surface,
    cardRefs,
    commentRefs,
    modeScrollPositions,
    suggestions,
    statusText,
    chooseCard,
    decide,
    addComment,
    deleteComment,
    editing,
    editInitialContent,
    editorRef,
    markEditDirty,
  } = review;
  // The draft content is the controller's live copy; the accepted body is the
  // only source for review mode. Both reading aids derive from that one value.
  const visibleMarkdown = editing
    ? (editInitialContent ?? doc?.content ?? '')
    : (doc?.content ?? '');
  const wordCount = useMemo(() => countDocumentWords(visibleMarkdown), [visibleMarkdown]);
  const draftOutlineHeadings = useMemo(
    () => (editing ? extractDocumentOutline(visibleMarkdown) : []),
    [editing, visibleMarkdown],
  );
  const outlineHeadings = editing ? draftOutlineHeadings : renderedOutline;
  const imageAssets = useMemo(
    () =>
      adapter?.reviewApi ? new ImageAssetClient(adapter.reviewApi.request, doc?.id ?? null) : null,
    [adapter?.reviewApi, doc?.id],
  );
  const assetReferences = useMemo(
    () =>
      editing
        ? collectImageAssetReferences(visibleMarkdown)
        : collectReviewImageAssetReferences(
            visibleMarkdown,
            previewMarkdownSource(visibleMarkdown, suggestions),
          ),
    [editing, visibleMarkdown, suggestions],
  );
  useEffect(() => () => imageAssets?.dispose(), [imageAssets]);
  useEffect(() => {
    if (!imageAssets) return;
    const missing = assetReferences.filter((reference) => !imageAssets.urlFor(reference));
    if (missing.length === 0) return;
    let cancelled = false;
    void prefetchImageAssets(imageAssets, missing).then(() => {
      if (!cancelled) setAssetVersion((version) => version + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [assetReferences, imageAssets]);
  const assetUrls = useMemo(() => {
    const urls: Record<string, string> = {};
    if (!imageAssets) return urls;
    for (const reference of assetReferences) {
      const url = imageAssets.urlFor(reference);
      if (url) urls[reference] = url;
    }
    return urls;
  }, [assetReferences, imageAssets, assetVersion]);
  const jumpToHeading = (heading: DocumentOutlineHeading) => {
    const scroller = scrollRef.current;
    const element =
      surface.current?.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')[heading.index];
    if (!scroller || !element) return;
    const reduceMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const top =
      scroller.scrollTop +
      element.getBoundingClientRect().top -
      scroller.getBoundingClientRect().top -
      120;
    scroller.scrollTo({ top: Math.max(0, top), behavior: reduceMotion ? 'auto' : 'smooth' });
    setActiveHeadingIndex(heading.index);
  };
  const reviewRendered = () => {
    setResizeTick((tick) => tick + 1);
  };
  useLayoutEffect(() => {
    if (editing) return;
    const next = extractRenderedDocumentOutline(
      surface.current?.querySelector('.space-markdown-review-content') ?? null,
    );
    setRenderedOutline((previous) =>
      JSON.stringify(previous) === JSON.stringify(next) ? previous : next,
    );
  }, [editing, resizeTick, suggestions, doc?.content, assetVersion, surface]);
  useEffect(() => {
    if (!outlineOpen) return;
    const scroller = scrollRef.current;
    const surfaceElement = surface.current;
    if (!scroller || !surfaceElement) return;
    const update = () => {
      const headings = Array.from(
        surfaceElement.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6'),
      );
      if (headings.length === 0) {
        setActiveHeadingIndex(-1);
        return;
      }
      const threshold = scroller.getBoundingClientRect().top + 160;
      let active = 0;
      for (let index = 0; index < headings.length; index += 1) {
        if (headings[index]!.getBoundingClientRect().top <= threshold) active = index;
        else break;
      }
      setActiveHeadingIndex((previous) => (previous === active ? previous : active));
    };
    update();
    scroller.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
    observer?.observe(surfaceElement);
    return () => {
      scroller.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      observer?.disconnect();
    };
  }, [outlineOpen, editing, outlineHeadings, resizeTick, surface]);
  const restoreModeScroll = () => {
    const snapshot = modeScrollPositions.current;
    modeScrollPositions.current = null;
    restoreViewport(snapshot);
  };
  // Milkdown can be ready a frame before React commits the docked toolbar.
  // Its height is part of the reading edge, so wait for that commit.
  useLayoutEffect(() => {
    if (editing && dockEditorToolbar && toolbar) restoreModeScroll();
  }, [editing, dockEditorToolbar, toolbar]);
  const visibleComments = useMemo(
    () => comments.filter((comment) => !['sent', 'processed'].includes(comment.status)),
    [comments],
  );
  const liveComments = useMemo(
    () => visibleComments.filter((comment) => commentRange(comment)),
    [visibleComments],
  );
  const staleComments = useMemo(
    () => visibleComments.filter((comment) => !commentRange(comment)),
    [visibleComments],
  );
  const hasAnnotations = suggestions.length > 0 || visibleComments.length > 0;
  const suggestionItems = useMemo<Extract<AnnotationItem, { kind: 'suggestion' }>[]>(
    () =>
      suggestions.map((item, index) => ({
        kind: 'suggestion',
        key: `suggestion:${item.id}`,
        id: item.id,
        item,
        index,
      })),
    [suggestions],
  );
  const commentItems = useMemo<Extract<AnnotationItem, { kind: 'comment' }>[]>(
    () =>
      liveComments.map((item) => ({
        kind: 'comment',
        key: `comment:${item.id}`,
        id: item.id,
        item,
      })),
    [liveComments],
  );
  const items = useMemo<AnnotationItem[]>(
    () => [...suggestionItems, ...commentItems],
    [suggestionItems, commentItems],
  );

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const update = () => setResizeTick((tick) => tick + 1);
    update();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
    observer?.observe(element);
    if (surface.current) observer?.observe(surface.current);
    window.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [doc?.content]);
  useLayoutEffect(() => {
    if (!outlineOpen) {
      setOutlineDocked(false);
      setOutlineOverlayStyle(undefined);
      return;
    }
    const wrap = scrollRef.current;
    const stage = stageRef.current;
    const paper = surface.current;
    if (!wrap || !stage || !paper) return;
    const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    const wrapStyle = getComputedStyle(wrap);
    const available =
      wrap.clientWidth - parseFloat(wrapStyle.paddingLeft) - parseFloat(wrapStyle.paddingRight);
    const stageStyle = getComputedStyle(stage);
    const outlineWidth = parseFloat(stageStyle.getPropertyValue('--outline-dock-width')) || 180;
    const gap = parseFloat(stageStyle.getPropertyValue('--outline-dock-gap')) || 12;
    const paperWidth = paper.getBoundingClientRect().width / scale;
    const rail = railRef.current;
    const railWidth = rail ? rail.getBoundingClientRect().width / scale : 0;
    const railVisible = railWidth > 0.5;
    const required = outlineWidth + gap + paperWidth + (railVisible ? gap + railWidth : 0);
    // At container widths that collapse the annotation rail the paper gets the
    // whole width; docking the outline there would re-expand the hidden rail
    // column and add horizontal overflow.
    const docked = !(hasAnnotations && !railVisible) && required * scale <= available + 1;
    setOutlineDocked(docked);
    if (docked) {
      setOutlineOverlayStyle(undefined);
      return;
    }
    const wrapRect = wrap.getBoundingClientRect();
    const toolbarRect = wrap
      .querySelector<HTMLElement>('.space-format-bar')
      ?.getBoundingClientRect();
    setOutlineOverlayStyle({
      left: wrapRect.left + 16,
      top: Math.max(wrapRect.top + 16, (toolbarRect?.bottom ?? 0) + 8),
      bottom: Math.max(8, innerHeight - wrapRect.bottom + 16),
      width: Math.max(0, Math.min(300, wrapRect.width - 32)),
      // The outline lives inside the zoomed stage. Counter the paper zoom while
      // floating so its viewport-measured rectangle applies 1:1, like the
      // annotation hover preview.
      zoom: 1 / scale,
    });
  }, [outlineOpen, hasAnnotations, zoom, resizeTick, editing, toolbar]);
  useEffect(() => {
    if (!document.fonts?.ready) return;
    let alive = true;
    void document.fonts.ready
      .then(() => {
        if (alive) setResizeTick((tick) => tick + 1);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  // Direct selection on the rendered paper is the primary comment entry point.
  // Comments are anchored to rendered Markdown text; source editing is not exposed.
  useEffect(() => {
    const element = surface.current;
    if (!element || !doc || editing) return;
    const raf: (callback: FrameRequestCallback) => number =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (callback) => window.setTimeout(() => callback(performance.now()), 0);
    const caf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
    let frame = 0;
    const capture = () => {
      frame = 0;
      if (composerOpen) return;
      if (document.activeElement?.tagName === 'TEXTAREA') return;
      const selection = window.getSelection?.();
      if (!selection || selection.rangeCount === 0) {
        setSelection((previous) => (previous ? null : previous));
        return;
      }
      const range = selection.getRangeAt(0);
      if (range.collapsed) {
        setSelection((previous) => (previous ? null : previous));
        return;
      }
      if (!element.contains(range.commonAncestorContainer)) {
        setSelection((previous) => (previous ? null : previous));
        return;
      }
      try {
        const next = capturePreviewSelection(element, range, doc.content, doc.version);
        if (next)
          setSelection((previous) =>
            previous &&
            previous.from === next.from &&
            previous.to === next.to &&
            previous.quote === next.quote
              ? previous
              : next,
          );
      } catch {}
    };
    const schedule = () => {
      if (!frame) frame = raf(capture);
    };
    document.addEventListener('selectionchange', schedule);
    return () => {
      document.removeEventListener('selectionchange', schedule);
      if (frame) caf(frame);
    };
  }, [composerOpen, doc, editing, setSelection, surface]);

  // Balloons are absolutely placed in the gutter, aligned to their anchor's
  // first line. The same DOM ranges drive the text highlights, connector dots
  // and SVG paths, so all three stay in sync with the Markdown source.
  useLayoutEffect(() => {
    if (!hasAnnotations || !doc) {
      setLayout((previous) =>
        previous.height === 0 &&
        !previous.lines.length &&
        !previous.highlights?.length &&
        !Object.keys(previous.positions).length
          ? previous
          : { positions: {}, lines: [], highlights: [], height: 0, minHeight: 0 },
      );
      return;
    }
    const stage = stageRef.current,
      paper = surface.current,
      rail = railRef.current;
    if (!stage || !paper || !rail) return;
    const next = measureAnnotationRail({
      stage,
      paper,
      rail,
      source: doc.content,
      scale: zoom,
      active,
      activeComment,
      items,
      cards: cardRefs.current,
      comments: commentRefs.current,
    });
    setLayout((previous) => {
      if (
        JSON.stringify(previous.positions) === JSON.stringify(next.positions) &&
        JSON.stringify(previous.lines) === JSON.stringify(next.lines) &&
        JSON.stringify(previous.highlights || []) === JSON.stringify(next.highlights) &&
        previous.height === next.height &&
        previous.minHeight === next.minHeight
      )
        return previous;
      return next;
    });
  }, [
    hasAnnotations,
    outlineOpen,
    outlineDocked,
    items,
    suggestions,
    liveComments,
    doc?.content,
    resizeTick,
    active,
    activeComment,
    confirmDelete,
    cardRefs,
    commentRefs,
    t,
    zoom,
  ]);
  useEffect(() => {
    if (!selection) setComposerOpen(false);
  }, [selection]);
  // A draft belongs to the anchor it was typed for. A different selection, or a
  // cleared one after a reload, starts empty instead of carrying the text onto a
  // different quote.
  const selectionKey = selection
    ? `${selection.from}:${selection.to}:${selection.quote.length}`
    : null;
  useEffect(() => {
    setDraft('');
    setMessage('');
  }, [selectionKey]);
  // Keyboard path for the same action as the floating button. Word opens a new
  // comment with Ctrl+Alt+M, so keep that shortcut on every platform
  // (Cmd+Alt+M on macOS).
  useEffect(() => {
    if (editing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (!(event.metaKey || event.ctrlKey) || !event.altKey) return;
      // Alt changes `key` on macOS (Option+M is "µ"), so match the physical key.
      if (event.code !== 'KeyM' && event.key !== 'm' && event.key !== 'M') return;
      if (
        event.target instanceof Element &&
        event.target.closest('input,textarea,select,[contenteditable="true"]')
      )
        return;
      if (!selection || composerOpen || busy) return;
      event.preventDefault();
      setMessage('');
      setComposerOpen(true);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [editing, selection, composerOpen, busy, setMessage]);
  useEffect(() => {
    setConfirmDelete(null);
  }, [comments]);
  useEffect(() => {
    setHoverPreview(null);
    return () => {
      if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    };
  }, [doc?.id]);
  useLayoutEffect(() => {
    const button = fabRef.current,
      paper = surface.current;
    if (!selection || composerOpen || busy || !button || !paper) return;
    const virtual = {
      contextElement: paper,
      getBoundingClientRect() {
        const mapped = sourceRangeToDom(
          readSourceSpans(paper, doc?.content),
          selection.from,
          selection.to,
        );
        if (mapped) return mapped.range.getBoundingClientRect?.() || paper.getBoundingClientRect();
        const wrap = paper.closest('.space-paper-wrap'),
          rect = wrap?.getBoundingClientRect(),
          anchor = selection.anchor;
        if (rect && anchor && wrap) {
          const left = rect.left + anchor.x - wrap.scrollLeft,
            top = rect.top + anchor.top - wrap.scrollTop;
          return {
            x: left,
            y: top,
            left,
            right: left,
            top,
            bottom: rect.top + anchor.bottom - wrap.scrollTop,
            width: 1,
            height: Math.max(1, anchor.bottom - anchor.top),
          };
        }
        return paper.getBoundingClientRect();
      },
    };
    let alive = true;
    const update = () =>
      computePosition(virtual, button, {
        placement: 'top',
        middleware: [offset(10), flip(), shift({ padding: 8 })],
      })
        .then(({ x, y }) => {
          if (alive) setFabPosition({ from: selection.from, to: selection.to, left: x, top: y });
        })
        .catch(() => {});
    const cleanup = autoUpdate(virtual, button, update);
    return () => {
      alive = false;
      cleanup();
    };
  }, [selection, composerOpen, busy, surface, resizeTick, zoom, doc?.content]);
  // Hints under the composer are recomputed from the same source spans the
  // capture used, so a decoration, font or zoom change cannot leave them on a
  // stale rectangle while the dialog stays open.
  useLayoutEffect(() => {
    if (!composerOpen || !selection || !doc) {
      setSelectionHints((previous) => (previous ? null : previous));
      return;
    }
    const paper = surface.current,
      wrap = paper?.closest('.space-paper-wrap');
    if (!paper || !wrap) return;
    const mapped = sourceRangeToDom(
      readSourceSpans(paper, doc.content),
      selection.from,
      selection.to,
    );
    if (!mapped) {
      setSelectionHints(null);
      return;
    }
    const wrapRect = wrap.getBoundingClientRect();
    const rects = rangeRects(mapped.range, wrapRect).map((rect) => ({
      ...rect,
      left: rect.left + wrap.scrollLeft,
      top: rect.top + wrap.scrollTop,
    }));
    setSelectionHints((previous) =>
      JSON.stringify(previous) === JSON.stringify(rects) ? previous : rects,
    );
  }, [composerOpen, selection, doc, resizeTick, zoom, surface]);
  useEffect(() => {
    if (review.editSaveError) return;
    setConfirmDiscard(false);
    setDiscarding(false);
    setDiscardError('');
    setDraftCopyState('');
  }, [review.editSaveError]);
  const remoteDeleted = review.remoteFailure?.code === 'DOCUMENT_NOT_FOUND';
  const copyDraft = async () => {
    try {
      const text =
        review.editorRef.current?.getMarkdown?.() ??
        review.editInitialContent ??
        doc?.content ??
        '';
      await copyTextWithFallback(text, adapter?.clipboard?.writeText);
      setDraftCopyState('copied');
    } catch {
      setDraftCopyState('failed');
    }
  };
  const discardDraft = async () => {
    setDiscarding(true);
    setDiscardError('');
    try {
      if (await review.discardEditDraftAndReload()) {
        setConfirmDiscard(false);
        review.dismissEditSaveError();
      } else setDiscardError(t('edit.loadLatestFailed'));
    } catch {
      setDiscardError(t('edit.loadLatestFailed'));
    } finally {
      setDiscarding(false);
    }
  };
  if (!doc)
    return (
      <section className="space-paper-wrap">
        <p className="space-loading" role="status">
          {review.message || t('empty.loading')}
        </p>
      </section>
    );

  const openComposer = () => {
    setMessage('');
    setComposerOpen(true);
  };
  const closeComposer = () => {
    setComposerOpen(false);
    setMessage('');
  };
  const saveComment = async () => {
    const created = await addComment();
    if (created) {
      setComposerOpen(false);
      setMessage('');
      setSelection(null);
    }
  };
  const askDelete = (id: string) => setConfirmDelete(id);
  const doDelete = async (id: string) => {
    if (await deleteComment(id)) setConfirmDelete(null);
  };
  const scrollToAnchor = (id: string) => {
    const comment = liveComments.find((item) => item.id === id);
    if (comment) {
      const range = commentRange(comment);
      if (range) scrollToSourceOffset(surface.current, range.from, doc.content);
    }
  };
  const activateFromBalloon = (id: string) => {
    setActive(null);
    setActiveComment(id);
    scrollToAnchor(id);
  };
  const activateSuggestion = (id: string) => {
    setActiveComment(null);
    setActive(id);
    chooseCard(id);
  };
  const keepHover = () => {
    if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
  };
  const showHoverPreview = (
    annotation: AnnotationItem,
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    const card =
      annotation.kind === 'suggestion'
        ? cardRefs.current.get(annotation.id)
        : commentRefs.current.get(annotation.id);
    const width = card?.offsetWidth || 300;
    const height = card?.offsetHeight || 180;
    const position = {
      key: annotation.key,
      ...hoverPreviewPosition({
        pointerX: event.clientX,
        pointerY: event.clientY,
        width,
        height,
        viewportWidth: typeof window !== 'undefined' ? window.innerWidth : 1280,
        viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 800,
      }),
    };
    setHoverPreview((previous) => (previous?.key === position.key ? previous : position));
  };
  const closeHover = () => {
    if (hoverTimer.current !== null) return;
    hoverTimer.current = setTimeout(() => {
      hoverTimer.current = null;
      setHoverPreview(null);
    }, 180);
  };
  const trackHover = (event: React.PointerEvent<HTMLDivElement>) => {
    // Insertions are rendered as widgets/ins nodes outside the source text
    // spans, so map their explicit suggestion id before trying source offsets.
    const suggestionId =
      event.target instanceof Element
        ? event.target.closest('[data-suggestion-id]')?.getAttribute('data-suggestion-id')
        : null;
    const insertedAnnotation =
      suggestionId == null
        ? null
        : suggestionItems.find((item) => String(item.id) === suggestionId);
    if (insertedAnnotation) {
      keepHover();
      showHoverPreview(insertedAnnotation, event);
      return;
    }
    const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
    const caretPosition = document.caretPositionFromPoint?.(event.clientX, event.clientY);
    const node = range?.startContainer || caretPosition?.offsetNode;
    const offset = range?.startOffset ?? caretPosition?.offset;
    if (!node || offset === undefined || !surface.current) {
      closeHover();
      return;
    }
    const sourceOffset = sourceOffsetAtDomPoint(surface.current, node, offset, doc.content);
    if (sourceOffset === null || !Number.isInteger(sourceOffset)) {
      closeHover();
      return;
    }
    const annotation = items.find((item) => {
      const range =
        item.kind === 'suggestion'
          ? { from: item.item.from, to: item.item.to }
          : commentRange(item.item);
      return (
        range &&
        (range.from === range.to
          ? sourceOffset === range.from
          : sourceOffset >= range.from && sourceOffset <= range.to)
      );
    });
    if (annotation) {
      keepHover();
      showHoverPreview(annotation, event);
    } else closeHover();
  };
  const handleMarkdownLinkClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const link =
      event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
    if (!link || !surface.current?.contains(link)) return;
    const target = classifyLink(
      link.getAttribute('href') ?? '',
      adapter?.navigation?.parseDocumentLink,
    );
    if (target.kind === 'web') {
      if (target.href.startsWith('#')) return;
      // A relative address can be preserved in Markdown even when this
      // page (for example an extension document) has no web origin.
      try {
        const url = new URL(target.href, link.baseURI);
        if (['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol)) {
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          return;
        }
      } catch {
        /* No usable navigation base. */
      }
    }
    event.preventDefault();
    if (target.kind === 'document' && event.type === 'click') {
      void Promise.resolve(adapter?.navigation?.openDocument?.(target.documentId)).catch(
        (error: unknown) => setMessage(errorText(error, t)),
      );
    }
  };
  const anchor = selection?.anchor;
  const fabBelow = (anchor?.top || 0) < 60;
  const fabLeft = Math.max(40, Math.min(anchor?.x || 0, (anchor?.wrapWidth || 120) - 40));
  // The preview counters the paper zoom so it keeps its natural size and its
  // viewport coordinates from hoverPreviewPosition apply without conversion.
  const previewZoom = 1 / (Number.isFinite(zoom) && zoom > 0 ? zoom : 1);
  // A measured position is only valid for the range it was measured for; a new
  // selection falls back to the capture-time anchor until the next measurement.
  const positionedFab =
    fabPosition &&
    selection &&
    fabPosition.from === selection.from &&
    fabPosition.to === selection.to
      ? { left: fabPosition.left, top: fabPosition.top }
      : null;
  return (
    <>
      <section
        className={`space-paper-wrap${editing ? ' is-editing' : ''}`}
        aria-label={t('paper.aria')}
        ref={scrollRef}
      >
        {editing && dockEditorToolbar && (
          <div className="space-editor-toolbar-host">
            {toolbar && <EditorToolbar {...toolbar} t={t} />}
          </div>
        )}
        <div
          className={`space-doc-stage${outlineOpen ? ' has-outline' : ''}${hasAnnotations ? ' has-annotations' : ''}${outlineOpen && outlineDocked ? ' is-outline-docked' : ''}`}
          ref={stageRef}
          style={{ zoom }}
        >
          <div
            ref={surface}
            onClickCapture={handleMarkdownLinkClick}
            onAuxClickCapture={handleMarkdownLinkClick}
            onPointerMove={editing ? undefined : trackHover}
            onPointerLeave={closeHover}
            className={`space-paper${doc.content.replace(/^# [^\r\n]*(?:\r?\n)+/, '').trim() ? '' : ' is-empty'}`}
            tabIndex={-1}
          >
            {editing ? (
              <MarkdownEditor
                key={review.editorKey}
                parseDocumentLink={adapter?.navigation?.parseDocumentLink}
                onInputPending={review.onInputPending}
                markdown={editInitialContent ?? doc.content}
                onToolbar={dockEditorToolbar ? setToolbar : undefined}
                editorRef={editorRef}
                onChange={(markdown) => markEditDirty(markdown)}
                onEditorReady={dockEditorToolbar ? undefined : restoreModeScroll}
                assetImages={imageAssets}
                t={t}
                autoFocus={review.autoFocus}
                zoom={zoom}
              />
            ) : (
              <MarkdownReview
                key="review"
                parseDocumentLink={adapter?.navigation?.parseDocumentLink}
                markdown={doc.content}
                suggestions={suggestions}
                assetUrls={assetUrls}
                label={t('edit.contentLabel')}
                onRendered={reviewRendered}
                onReady={restoreModeScroll}
              />
            )}
          </div>
          <div className="space-anchor-layer" aria-hidden="true">
            {layout.highlights?.map((highlight) => (
              <span
                key={highlight.key}
                className={`space-anchor-rect is-${highlight.kind} is-${highlight.tone || highlight.kind}${highlight.deleted ? ' is-deleted' : ''}${highlight.active ? ' is-active' : ''}${highlight.caret ? ' is-caret' : ''}${highlight.outline ? ' is-outline' : ''}`}
                style={{
                  left: highlight.left,
                  top: highlight.top,
                  width: highlight.width,
                  height: highlight.height,
                }}
              />
            ))}
          </div>
          {outlineOpen && (
            <DocumentOutline
              headings={outlineHeadings}
              activeIndex={activeHeadingIndex}
              onJump={jumpToHeading}
              onClose={onOutlineClose}
              t={t}
              overlay={!outlineDocked}
              style={outlineDocked ? undefined : outlineOverlayStyle}
            />
          )}
          {hasAnnotations && (
            <aside
              className="space-comment-rail"
              ref={railRef}
              aria-label={t('annotations.title')}
              style={{ minHeight: layout.minHeight || undefined }}
            >
              <div className="space-comment-spacer" style={{ height: layout.height || 0 }} />
              <div className="space-comment-balloons is-positioned">
                {suggestionItems.map((annotation) => (
                  <SuggestionBalloon
                    key={annotation.key}
                    item={annotation.item}
                    active={active === annotation.item.id}
                    busy={busy}
                    t={t}
                    onActivate={() => activateSuggestion(annotation.item.id)}
                    readOnly={readOnly}
                    onDecide={(decision) => decide(annotation.item.id, decision)}
                    onPointerEnter={keepHover}
                    onPointerLeave={closeHover}
                    setRef={(id, el) => {
                      if (el) cardRefs.current.set(id, el);
                      else cardRefs.current.delete(id);
                    }}
                    style={{
                      top: layout.positions[annotation.key],
                      visibility:
                        layout.positions[annotation.key] === undefined ? 'hidden' : undefined,
                      ...(hoverPreview?.key === annotation.key
                        ? {
                            '--hover-x': `${hoverPreview.left}px`,
                            '--hover-y': `${hoverPreview.top}px`,
                            '--preview-zoom': String(previewZoom),
                          }
                        : {}),
                    }}
                    className={hoverPreview?.key === annotation.key ? 'is-hover-preview' : ''}
                  />
                ))}
                {liveComments.map((comment) => (
                  <CommentBalloon
                    key={comment.id}
                    comment={comment}
                    author={user}
                    active={activeComment === comment.id}
                    busy={busy}
                    t={t}
                    statusText={statusText}
                    readOnly={readOnly}
                    confirming={confirmDelete === comment.id}
                    onAskDelete={askDelete}
                    onConfirmDelete={doDelete}
                    onCancelDelete={() => setConfirmDelete(null)}
                    onActivate={activateFromBalloon}
                    onPointerEnter={keepHover}
                    onPointerLeave={closeHover}
                    setRef={(id, el) => {
                      if (el) commentRefs.current.set(id, el);
                      else commentRefs.current.delete(id);
                    }}
                    style={{
                      top: layout.positions[`comment:${comment.id}`],
                      visibility:
                        layout.positions[`comment:${comment.id}`] === undefined
                          ? 'hidden'
                          : undefined,
                      ...(hoverPreview?.key === `comment:${comment.id}`
                        ? {
                            '--hover-x': `${hoverPreview.left}px`,
                            '--hover-y': `${hoverPreview.top}px`,
                            '--preview-zoom': String(previewZoom),
                          }
                        : {}),
                    }}
                    className={
                      hoverPreview?.key === `comment:${comment.id}` ? 'is-hover-preview' : ''
                    }
                  />
                ))}
              </div>
              {staleComments.length > 0 && (
                <section className="space-comment-stale" aria-label={t('comment.staleGroup')}>
                  <h3>{t('comment.staleGroup')}</h3>
                  <p className="space-muted">{t('comment.staleHint')}</p>
                  {staleComments.map((comment) => (
                    <CommentBalloon
                      key={comment.id}
                      comment={comment}
                      author={user}
                      active={activeComment === comment.id}
                      busy={busy}
                      t={t}
                      statusText={statusText}
                      readOnly={readOnly}
                      confirming={confirmDelete === comment.id}
                      onAskDelete={askDelete}
                      onConfirmDelete={doDelete}
                      onCancelDelete={() => setConfirmDelete(null)}
                      onActivate={() => {}}
                      setRef={(id, el) => {
                        if (el) commentRefs.current.set(id, el);
                        else commentRefs.current.delete(id);
                      }}
                    />
                  ))}
                </section>
              )}
            </aside>
          )}
          {layout.lines.length > 0 && (
            <svg className="space-comment-lines" aria-hidden="true">
              {layout.lines.map((line) => (
                <g key={line.key} className={line.active ? 'is-active' : undefined}>
                  <path
                    pathLength="1"
                    className={`space-connector-line is-${line.kind} is-${line.tone}`}
                    d={line.d}
                  />
                  <circle
                    className={`space-connector-dot is-origin is-${line.kind} is-${line.tone}`}
                    cx={line.x1}
                    cy={line.y1}
                    r="2"
                  />
                  <circle
                    className={`space-connector-dot is-target is-${line.kind} is-${line.tone}`}
                    cx={line.x2}
                    cy={line.y2}
                    r="4"
                  />
                </g>
              ))}
            </svg>
          )}
        </div>
        {editing && dockEditorToolbar && toolbar && <EditorFloats {...toolbar} t={t} />}
        <div className="space-comment-layer">
          {!readOnly && selection && !composerOpen && !busy && (
            <button
              ref={fabRef}
              type="button"
              className={`space-comment-fab${!positionedFab && fabBelow ? ' is-below' : ''}${positionedFab ? ' is-positioned' : ''}`}
              style={
                positionedFab || {
                  left: fabLeft,
                  top: fabBelow ? (anchor?.bottom || 0) + 10 : (anchor?.top || 0) - 10,
                }
              }
              onMouseDown={(event) => event.preventDefault()}
              onClick={openComposer}
              aria-haspopup="dialog"
              aria-keyshortcuts="Control+Alt+M Meta+Alt+M"
              aria-label={t('comment.bubble')}
              title={t('comment.shortcut')}
            >
              <CommentIcon />
              <span>{t('comment.bubble')}</span>
            </button>
          )}
          <SpaceDialog
            open={Boolean(selection && composerOpen)}
            onClose={() => {
              setComposerOpen(false);
              setMessage('');
            }}
            labelledBy={commentTitleId}
            title={t('comment.addTitle')}
            closeLabel={t('dialog.close')}
            className="space-comment-dialog"
            initialFocusRef={textareaRef}
            actions={
              selection && (
                <>
                  <button type="button" onClick={closeComposer}>
                    {t('comment.cancel')}
                  </button>
                  <button
                    type="button"
                    className="is-primary"
                    disabled={busy || !draft.trim()}
                    onClick={saveComment}
                  >
                    {t('comment.save')}
                  </button>
                </>
              )
            }
          >
            {selection && (
              <>
                <p className="space-comment-selected">
                  {t('comment.selected', { quote: selection.quote })}
                </p>
                <label htmlFor={commentFieldId}>{t('comment.label')}</label>
                <textarea
                  ref={textareaRef}
                  autoFocus
                  id={commentFieldId}
                  rows={4}
                  maxLength={4000}
                  aria-describedby={commentHintId}
                  value={draft}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    if (message) setMessage('');
                  }}
                  onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                      event.preventDefault();
                      if (!busy && draft.trim()) void saveComment();
                    }
                  }}
                />
                <p id={commentHintId} className="space-comment-hint">
                  {t('comment.submitHint')}
                </p>
                {message && (
                  <p className="space-comment-error" role="alert">
                    {message}
                  </p>
                )}
              </>
            )}
          </SpaceDialog>
          <SpaceDialog
            open={Boolean(review.editSaveError) && !confirmDiscard}
            onClose={review.dismissEditSaveError}
            labelledBy={editSaveErrorTitleId}
            title={t('edit.saveErrorTitle')}
            closeLabel={t('dialog.close')}
            className="space-comment-dialog"
            actions={
              <>
                <button
                  type="button"
                  disabled={review.editSaveState === 'saving'}
                  onClick={() => void copyDraft()}
                >
                  {t('edit.copyDraft')}
                </button>
                {!remoteDeleted && (
                  <button
                    type="button"
                    disabled={review.editSaveState === 'saving'}
                    onClick={() => {
                      void review.persistEdit({ showError: true }).catch(() => {});
                    }}
                  >
                    {t('edit.retrySave')}
                  </button>
                )}
                <button type="button" autoFocus onClick={review.dismissEditSaveError}>
                  {t('edit.keepEditing')}
                </button>
                <button type="button" className="is-danger" onClick={() => setConfirmDiscard(true)}>
                  {t('edit.discardAndReload')}
                </button>
              </>
            }
          >
            <p role="alert">{review.editSaveError}</p>
            <p className="space-muted">
              {remoteDeleted ? t('edit.remoteDeleted') : t('edit.saveErrorKeepEditing')}
            </p>
            {draftCopyState && (
              <p role="status">
                {draftCopyState === 'copied' ? t('edit.draftCopied') : t('edit.copyFailed')}
              </p>
            )}
          </SpaceDialog>
          <SpaceDialog
            open={confirmDiscard && Boolean(review.editSaveError)}
            onClose={() => {
              if (!discarding) setConfirmDiscard(false);
            }}
            labelledBy={`${editSaveErrorTitleId}-discard`}
            title={t('edit.discardConfirmTitle')}
            closeLabel={t('dialog.close')}
            className="space-comment-dialog"
            actions={
              <>
                <button
                  type="button"
                  autoFocus
                  disabled={discarding}
                  onClick={() => setConfirmDiscard(false)}
                >
                  {t('home.cancel')}
                </button>
                <button
                  type="button"
                  className="is-danger"
                  disabled={discarding}
                  onClick={() => void discardDraft()}
                >
                  {t('edit.discardConfirmAction')}
                </button>
              </>
            }
          >
            <p role="alert">
              {t('edit.discardConfirmDescription', { version: doc?.version ?? '' })}
            </p>
            {discardError && (
              <p className="space-draft-error" role="alert">
                {discardError}
              </p>
            )}
          </SpaceDialog>
          {!readOnly &&
            composerOpen &&
            (selectionHints || selection?.rects || []).map((rect, index) => (
              <span
                key={index}
                className="space-selection-hint"
                style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
              />
            ))}
        </div>
      </section>
      <footer className="space-doc-status">
        <div className="space-doc-status-leading">
          <span className="space-doc-status-note">
            {editing ? t('status.editing') : t('status.readonly')}
          </span>
          {draftOptions}
        </div>
        <DocumentWordCount count={wordCount} editing={editing} t={t} />
      </footer>
    </>
  );
}
