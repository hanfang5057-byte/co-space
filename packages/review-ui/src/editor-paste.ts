import { validHref } from './editor-link.tsx';
export function cleanPaste(html: string, onFlatten: () => void) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const root = template.content;
  for (const node of root.querySelectorAll(
    'script,style,iframe,object,embed,link,meta,source,video,audio,svg',
  ))
    node.remove();
  for (const img of root.querySelectorAll('img')) img.replaceWith(img.alt);
  for (const a of root.querySelectorAll('a'))
    if (!validHref(a.getAttribute('href')?.trim() ?? '')) a.replaceWith(...a.childNodes);
  wordLists(root);
  for (const node of root.querySelectorAll<HTMLElement>('*')) {
    const { fontWeight, fontStyle, textDecorationLine, textAlign } = node.style;
    for (const name of node.getAttributeNames())
      if (
        ![
          'href',
          'rowspan',
          'colspan',
          'start',
          'data-item-type',
          'data-checked',
          'data-language',
          'data-pm-slice',
          'title',
        ].includes(name)
      )
        node.removeAttribute(name);
    Object.assign(node.style, { fontWeight, fontStyle, textDecorationLine, textAlign });
  }
  let changed = false;
  for (const table of [...template.content.querySelectorAll('table')].reverse()) {
    if (
      !Array.from(table.rows).some((row) =>
        Array.from(row.cells).some((cell) => cell.colSpan !== 1 || cell.rowSpan !== 1),
      )
    )
      continue;
    const text = document.createElement('p');
    for (const row of table.rows) {
      if (text.childNodes.length) text.append(document.createElement('br'));
      text.append(Array.from(row.cells, (cell) => cell.textContent.trim()).join(' | '));
    }
    table.replaceWith(text);
    changed = true;
  }
  if (changed) onFlatten();
  return template.innerHTML;
}
// Word encodes list depth and numbering as CSS on ordinary paragraphs.
function wordLists(root: DocumentFragment) {
  const stack: (HTMLUListElement | HTMLOListElement)[] = [];
  let previous: Element | undefined;
  for (const p of root.querySelectorAll('p')) {
    const match = /mso-list:\s*\w+\s+level(\d+)/i.exec(p.getAttribute('style') ?? '');
    const marker = Array.from(p.querySelectorAll('span')).find((n) =>
      /mso-list:\s*ignore/i.test(n.getAttribute('style') ?? ''),
    );
    if (!match || !marker) continue;
    if (previous !== p.previousElementSibling) stack.length = 0;
    const depth = Math.min(stack.length, Math.max(0, Number(match[1]) - 1));
    const ordered = /^\s*(?:\d+|[a-z]+)[.)]/i.test(marker.textContent);
    const tag = ordered ? 'ol' : 'ul';
    stack.length = depth + 1;
    if (stack[depth]?.localName !== tag) {
      const list = document.createElement(tag);
      const start = parseInt(marker.textContent, 10);
      if (ordered && start > 1) list.setAttribute('start', String(start));
      if (depth) stack[depth - 1]!.lastElementChild!.append(list);
      else p.before(list);
      stack[depth] = list;
    }
    marker.remove();
    const item = document.createElement('li');
    stack[depth]!.append(item);
    item.append(p);
    previous = stack[0];
  }
}
