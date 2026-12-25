import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { Selection, TextSelection } from '@milkdown/kit/prose/state';
import { GapCursor } from '@milkdown/kit/prose/gapcursor';

/**
 * Build a selection for positions that may not point into inline content.
 *
 * Positions collected before an asynchronous edit, selection ranges spanning
 * block boundaries and clicks in the space between blocks can all resolve to
 * `doc` or to a leaf block. `TextSelection.create` accepts those endpoints but
 * keeps a selection outside any textblock. `TextSelection.between` moves each
 * endpoint into the closest inline content (or the closest node/all selection
 * when the document has none) and clamps positions to the current document.
 */
export function textSelectionAt(doc: ProseNode, from: number, to = from): Selection {
  const size = doc.content.size;
  const anchor = Math.max(0, Math.min(size, from));
  const head = Math.max(0, Math.min(size, to));
  return TextSelection.between(doc.resolve(anchor), doc.resolve(head));
}

/**
 * Restore the selection mode captured when an asynchronous paste began.
 * Text selections are normalized to the pending anchor, while non-text
 * selections (select-all, node, gap cursor, table cells) must remain the
 * exact range the user selected. When that extent cannot be guaranteed,
 * return null so the caller cancels the paste instead of replacing a
 * different part of the document.
 */
export function pendingSelectionAt(
  doc: ProseNode,
  original: Selection,
  from: number,
  to: number,
): Selection | null {
  if (original instanceof TextSelection) return textSelectionAt(doc, from, to);
  if (original.$anchor.doc === doc && original.from === from && original.to === to) {
    const restored = original.getBookmark().resolve(doc);
    if (
      restored.constructor === original.constructor &&
      restored.from === from &&
      restored.to === to
    )
      return restored;
  }
  if (original instanceof GapCursor && from === to) {
    const pos = Math.max(0, Math.min(doc.content.size, from));
    const restored = new GapCursor(doc.resolve(pos)).getBookmark().resolve(doc);
    if (restored instanceof GapCursor && restored.from === pos) return restored;
  }
  return null;
}
