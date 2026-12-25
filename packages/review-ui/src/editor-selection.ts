import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { Selection, TextSelection } from '@milkdown/kit/prose/state';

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
