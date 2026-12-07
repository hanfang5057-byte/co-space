/** Keep annotation color tied to what the suggestion does, not just its card type. */
type Annotation =
  | {
      kind?: string;
      item?: { expected?: unknown; replacement?: unknown };
      expected?: unknown;
      replacement?: unknown;
    }
  | null
  | undefined;
export function annotationTone(
  annotation: Annotation,
): 'comment' | 'deletion' | 'insertion' | 'replacement' {
  if (annotation?.kind !== 'suggestion') return 'comment';
  const item = annotation.item || annotation;
  const removes = typeof item.expected === 'string' && item.expected.length > 0;
  const adds = typeof item.replacement === 'string' && item.replacement.length > 0;
  if (removes && !adds) return 'deletion';
  if (adds && !removes) return 'insertion';
  return 'replacement';
}

/** Index each suggestion's visible diff ranges and last character once per layout pass. */
export function suggestionVisuals(root: HTMLElement | null | undefined): Map<
  string,
  {
    ranges: Array<{ range: Range; tone: 'deletion' | 'insertion' | null }>;
    end: { range: Range; tone: 'deletion' | 'insertion' | null } | null;
  }
> {
  const visuals = new Map<
    string,
    {
      ranges: Array<{ range: Range; tone: 'deletion' | 'insertion' | null }>;
      end: { range: Range; tone: 'deletion' | 'insertion' | null } | null;
    }
  >();
  if (!root) return visuals;
  const walker = root.ownerDocument.createTreeWalker(root, 4);
  let node;
  while ((node = walker.nextNode())) {
    const marker = node.parentElement?.closest('[data-suggestion-id]');
    const id = marker?.getAttribute('data-suggestion-id');
    if (!id) continue;
    const mark = node.parentElement?.closest('.space-suggestion-delete, .space-suggestion-insert');
    const tone = mark?.classList.contains('space-suggestion-delete')
      ? 'deletion'
      : mark?.classList.contains('space-suggestion-insert')
        ? 'insertion'
        : null;
    let visual = visuals.get(id);
    if (!visual) {
      visual = { ranges: [], end: null };
      visuals.set(id, visual);
    }
    const contentRange = root.ownerDocument.createRange();
    contentRange.selectNodeContents(node);
    if (contentRange.getClientRects().length) visual.ranges.push({ range: contentRange, tone });

    const text = node.nodeValue ?? '';
    const characters = Array.from(text);
    let end = text.length;
    while (characters.length) {
      const character = characters.pop() ?? '';
      end -= character.length;
      if (/^\s+$/u.test(character)) continue;
      const range = root.ownerDocument.createRange();
      range.setStart(node, end);
      range.setEnd(node, end + character.length);
      if (range.getClientRects().length) {
        visual.end = { range, tone };
        break;
      }
    }
  }
  return visuals;
}
