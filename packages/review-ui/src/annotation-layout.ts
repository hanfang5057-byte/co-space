import type { Suggestion } from '@cospace/review-core';
import { annotationConnector } from './annotation-connector.ts';
import { annotationTone, suggestionVisuals } from './annotation-tone.ts';
import { rangeRects, readSourceSpans, sourceRangeToDom } from './markdown-dom.ts';
import { commentRange, type ReviewUIComment } from './review-comments.ts';

export interface RectBox {
  left: number;
  top: number;
  right?: number;
  bottom?: number;
  width: number;
  height: number;
}

interface PositionedRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

type HighlightRect = RectBox & {
  key: string;
  kind: string;
  tone?: string;
  deleted?: boolean;
  active: boolean;
  caret: boolean;
  outline?: boolean;
  keys?: string[];
  activeRects?: HighlightRect[];
};

interface ConnectorLine {
  key: string;
  kind: string;
  tone: string;
  active: boolean;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  d: string;
}

export interface RailLayout {
  positions: Record<string, number>;
  lines: ConnectorLine[];
  highlights: HighlightRect[];
  height: number;
  minHeight: number;
}

export type AnnotationItem =
  | { kind: 'suggestion'; key: string; id: string; item: Suggestion; index: number }
  | { kind: 'comment'; key: string; id: string; item: ReviewUIComment };

/**
 * Coalesce overlapping comment rectangles so translucent anchor fills are
 * painted once. Keep an active range as a transparent outline over that fill.
 * @param {Array<object>} highlights - comment rectangles and zero-width carets.
 * @returns {Array<object>} non-overlapping fills plus active outlines.
 */
export function mergeCommentHighlights(highlights: HighlightRect[]): HighlightRect[] {
  const carets = highlights.filter((item) => item.caret);
  const passthrough = highlights.filter((item) => !item.caret && item.kind !== 'comment');
  const rectangles = highlights
    .filter((item) => !item.caret && item.kind === 'comment')
    .sort((a, b) => a.top - b.top || a.height - b.height || a.left - b.left);
  const merged: HighlightRect[] = [];
  for (const item of rectangles) {
    const previous = merged.at(-1);
    if (
      previous &&
      Math.abs(previous.top - item.top) <= 1 &&
      Math.abs(previous.height - item.height) <= 1 &&
      item.left <= previous.left + previous.width
    ) {
      const right = Math.max(previous.left + previous.width, item.left + item.width);
      previous.width = right - previous.left;
      previous.active = previous.active || item.active;
      previous.keys ??= [];
      previous.activeRects ??= [];
      previous.keys.push(item.key);
      if (item.active) previous.activeRects.push(item);
    } else {
      merged.push({
        ...item,
        active: false,
        keys: [item.key],
        activeRects: item.active ? [item] : [],
      });
    }
  }
  const fills: HighlightRect[] = merged.map((item) => ({
    key: `comment-fill:${(item.keys || []).join('|')}`,
    kind: 'comment',
    active: false,
    left: item.left,
    top: item.top,
    width: item.width,
    height: item.height,
    caret: false,
    keys: [],
    activeRects: [],
  }));
  const outlines = merged.flatMap((item) =>
    (item.activeRects || []).map((rect) => ({
      ...rect,
      key: `${rect.key}:active-outline`,
      active: true,
      outline: true,
    })),
  );
  return [...fills, ...passthrough, ...carets, ...outlines];
}

/** Measure annotation anchors, highlights, and balloon positions in stage coordinates. */
export function measureAnnotationRail({
  stage,
  paper,
  rail,
  source,
  scale,
  active,
  activeComment,
  items,
  cards,
  comments,
}: {
  stage: HTMLElement;
  paper: HTMLElement;
  rail: HTMLElement;
  source: string;
  scale: number;
  active: string | null;
  activeComment: string | null;
  items: AnnotationItem[];
  cards: ReadonlyMap<string, HTMLElement>;
  comments: ReadonlyMap<string, HTMLElement>;
}): RailLayout {
  const stageRect = stage.getBoundingClientRect();
  const paperRect = paper.getBoundingClientRect();
  const railRect = rail.getBoundingClientRect();
  const spans = readSourceSpans(paper, source);
  const activeKey =
    active != null
      ? `suggestion:${active}`
      : activeComment != null
        ? `comment:${activeComment}`
        : null;
  const anchorRects = new Map<
      string,
      {
        left: number;
        right: number;
        top: number;
        bottom: number;
        height: number;
        end: RectBox;
        tone: string;
      }
    >(),
    highlights: HighlightRect[] = [];
  const suggestionMarks = suggestionVisuals(paper);
  for (const annotation of items) {
    const range =
      annotation.kind === 'suggestion'
        ? { from: annotation.item.from, to: annotation.item.to }
        : commentRange(annotation.item);
    if (!range) continue;
    const visual = suggestionMarks.get(String(annotation.id));
    const visualEnd = annotation.kind === 'suggestion' ? visual?.end : null;
    const mapped = sourceRangeToDom(spans, range.from, range.to);
    if (!mapped && !visualEnd) continue;
    const anchorRange = visualEnd?.range || mapped!.range;
    const operationTone =
      annotation.kind === 'comment'
        ? 'comment'
        : annotationTone({
            kind: 'suggestion',
            expected: annotation.item.expected,
            replacement: annotation.item.replacement,
          });
    const tone = visualEnd?.tone || operationTone;
    const toStageRect = (rect: PositionedRect): PositionedRect => ({
      left: rect.left / scale,
      top: rect.top / scale,
      right: rect.right / scale,
      bottom: rect.bottom / scale,
      width: rect.width / scale,
      height: rect.height / scale,
    });
    const sourceRects = mapped ? rangeRects(mapped.range, stageRect).map(toStageRect) : [];
    let rects = rangeRects(anchorRange, stageRect).map(toStageRect);
    if (!rects.length) {
      const fallback = (
        mapped?.startSpan.element || anchorRange.startContainer.parentElement
      )?.getBoundingClientRect();
      if (fallback && (fallback.width || fallback.height))
        rects = [
          {
            left: (fallback.left - stageRect.left) / scale,
            top: (fallback.top - stageRect.top) / scale,
            right: (fallback.right - stageRect.left) / scale,
            bottom: (fallback.bottom - stageRect.top) / scale,
            width: fallback.width / scale,
            height: fallback.height / scale,
          },
        ];
    }
    const first = rects[0];
    const last = rects.at(-1);
    if (!first || !last) continue;
    anchorRects.set(annotation.key, {
      left: first.left,
      right: first.right,
      top: first.top,
      bottom: first.bottom,
      height: first.height,
      end: last,
      tone,
    });
    const isActive = annotation.key === activeKey;
    if (annotation.kind === 'suggestion' && visual?.ranges.length) {
      visual.ranges.forEach(({ range: markRange, tone: markTone }, markIndex) =>
        rangeRects(markRange, stageRect).forEach((rect: PositionedRect, rectIndex: number) => {
          if (rect.width > 0 && rect.height > 0)
            highlights.push({
              key: `${annotation.key}:mark:${markIndex}:${rectIndex}`,
              kind: annotation.kind,
              tone: markTone || operationTone,
              deleted: (markTone || operationTone) === 'deletion',
              active: isActive,
              left: rect.left / scale,
              top: rect.top / scale,
              width: rect.width / scale,
              height: rect.height / scale,
              caret: false,
            });
        }),
      );
    } else if (range.from === range.to) {
      highlights.push({
        key: `${annotation.key}:caret`,
        kind: annotation.kind,
        tone: operationTone,
        active: isActive,
        left: Math.max(0, first.left - 1),
        top: first.top,
        width: 2,
        height: Math.max(first.height, 18),
        caret: true,
      });
    } else {
      sourceRects.forEach((rect, index) => {
        if (rect.width > 0 && rect.height > 0)
          highlights.push({
            key: `${annotation.key}:${index}`,
            kind: annotation.kind,
            tone: operationTone,
            deleted: operationTone === 'deletion',
            active: isActive,
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
            caret: false,
          });
      });
    }
  }
  const mergedHighlights = mergeCommentHighlights(highlights);
  const ordered = [...items].sort((left, right) => {
    const a =
      anchorRects.get(left.key)?.top ??
      ('anchor' in left.item ? (left.item.anchor?.from ?? 0) : (left.item.from ?? 0));
    const b =
      anchorRects.get(right.key)?.top ??
      ('anchor' in right.item ? (right.item.anchor?.from ?? 0) : (right.item.from ?? 0));
    return a - b || left.key.localeCompare(right.key);
  });
  const positions: Record<string, number> = {},
    lines: ConnectorLine[] = [];
  let cursor = 8;
  for (const annotation of ordered) {
    const balloon =
      annotation.kind === 'suggestion' ? cards.get(annotation.id) : comments.get(annotation.id);
    if (!balloon) continue;
    const anchor = anchorRects.get(annotation.key);
    const height = balloon.offsetHeight || 0;
    const offset =
      annotation.kind === 'suggestion' ? annotation.item.from : (annotation.item.anchor?.from ?? 0);
    const sourceTop = source.length
      ? paper.offsetHeight * Math.max(0, Math.min(1, offset / source.length))
      : 0;
    const top = Math.max(anchor?.top ?? sourceTop, cursor);
    positions[annotation.key] = top;
    cursor = top + height + 10;
    if (anchor) {
      const geometry = annotationConnector(
        { right: anchor.end.right ?? anchor.right, bottom: anchor.end.bottom ?? anchor.bottom },
        (railRect.left - stageRect.left) / scale,
        top,
        height,
        (paperRect.right - stageRect.left) / scale,
      );
      lines.push({
        key: annotation.key,
        kind: annotation.kind,
        tone: anchor.tone,
        active: annotation.key === activeKey,
        ...geometry,
      });
    }
  }
  const minHeight = Math.max(paper.offsetHeight, cursor);
  return { positions, lines, highlights: mergedHighlights, height: cursor, minHeight };
}
