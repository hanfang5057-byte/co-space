// A mode change replaces the entire document DOM. Track a text block by
// position as well as content so repeated headings cannot jump to the first one.
function blocks(paper: HTMLElement) {
  return paper.querySelectorAll<HTMLElement>(
    ':is(.ProseMirror,.space-markdown-review-content) > :is(p,h1,h2,h3,h4,h5,h6)',
  );
}

function readingEdge(scroll: HTMLElement) {
  const top = scroll.getBoundingClientRect().top;
  const toolbar = scroll.querySelector('.space-format-bar')?.getBoundingClientRect();
  return toolbar && toolbar.top <= top + 1 ? Math.max(top, toolbar.bottom) : top;
}

function visibleBlock(paper: HTMLElement, scroll: HTMLElement) {
  const items = blocks(paper);
  const edge = readingEdge(scroll);
  let low = 0,
    high = items.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (items[mid]!.getBoundingClientRect().bottom <= edge) low = mid + 1;
    else high = mid;
  }
  const block = items[low];
  if (!block) return null;
  const top = block.getBoundingClientRect().top;
  if (top >= scroll.getBoundingClientRect().bottom) return null;
  return { index: low, tag: block.tagName, text: block.textContent, offset: top - edge };
}

export function captureModeScroll(paper: HTMLElement | null) {
  if (!paper) return null;
  const wrap = paper.closest('.space-paper-wrap');
  const positions = [];
  for (
    let element: HTMLElement | null = paper;
    element && element !== document.documentElement;
    element = element.parentElement
  ) {
    if (!['auto', 'scroll', 'overlay'].includes(getComputedStyle(element).overflowY)) continue;
    const top = element.scrollTop;
    const bottom = top > 0 && element.scrollHeight - element.clientHeight - top <= 1;
    positions.push({
      element,
      top,
      left: element.scrollLeft,
      bottom,
      anchor: element === wrap && top > 0 && !bottom ? visibleBlock(paper, element) : null,
    });
  }
  return { paper, positions };
}

export function restoreModeScroll(snapshot: ReturnType<typeof captureModeScroll>) {
  if (!snapshot) return;
  const { paper, positions } = snapshot;
  const root = paper.querySelector('.ProseMirror,.space-markdown-review-content');
  if (!root) return;
  // The docked toolbar is committed after the editor reports ready.
  requestAnimationFrame(() => {
    if (!paper.contains(root) || !paper.isConnected) return;
    for (const { element, top, left, bottom, anchor } of positions) {
      if (!element.isConnected) continue;
      element.scrollLeft = left;
      element.scrollTop = bottom ? element.scrollHeight : top;
      if (!anchor) continue;
      const block = blocks(paper)[anchor.index];
      if (block?.tagName !== anchor.tag || block.textContent !== anchor.text) continue;
      element.scrollTop += block.getBoundingClientRect().top - readingEdge(element) - anchor.offset;
    }
  });
}
