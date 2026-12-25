import { classifyLink, type DocumentLinkParser } from './markdown-link.ts';
import { parseImageAssetReference } from '@cospace/adapter-contract';
export interface PasteNotice {
  links: boolean;
  lists: boolean;
  tables: boolean;
}
export function cleanPaste(
  html: string,
  notify: (notice: PasteNotice) => void,
  parseDocumentLink?: DocumentLinkParser,
) {
  let links = false;
  const template = document.createElement('template');
  template.innerHTML = html;
  const root = template.content;
  for (const node of root.querySelectorAll(
    'script,style,iframe,object,embed,link,meta,source,video,audio,svg',
  ))
    node.remove();
  for (const img of root.querySelectorAll('img')) {
    if (parseImageAssetReference(img.getAttribute('src') ?? '')) continue;
    img.replaceWith(img.alt);
  }
  for (const a of root.querySelectorAll('a'))
    if (classifyLink(a.getAttribute('href') ?? '', parseDocumentLink).kind === 'blocked') {
      links = true;
      a.replaceWith(...a.childNodes);
    }
  const lists = wordLists(root);
  for (const node of root.querySelectorAll<HTMLElement>('*')) {
    const { fontWeight, fontStyle, textDecorationLine, textAlign } = node.style;
    const allowed = [
      'href',
      'rowspan',
      'colspan',
      'start',
      'data-item-type',
      'data-checked',
      'data-language',
      'data-pm-slice',
      'title',
    ];
    if (node.tagName === 'IMG' && parseImageAssetReference(node.getAttribute('src') ?? ''))
      allowed.push('src', 'alt');
    for (const name of node.getAttributeNames())
      if (!allowed.includes(name)) node.removeAttribute(name);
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
  if (changed || links || lists) notify({ links, lists, tables: changed });
  return template.innerHTML;
}
// Word encodes list depth and numbering as CSS on ordinary paragraphs.
function wordLists(root: DocumentFragment) {
  interface Level {
    list: HTMLOListElement | HTMLUListElement;
    next: number | null;
  }
  const stack: Level[] = [];
  let identity = '',
    fallback = false;
  for (const p of root.querySelectorAll('p')) {
    const match = /mso-list:\s*(l\d+)\s+level(\d+)\s+(lfo\d+)\b/i.exec(
      p.getAttribute('style') ?? '',
    );
    const marker = Array.from(p.querySelectorAll('span')).find((n) =>
      /mso-list:\s*ignore/i.test(n.getAttribute('style') ?? ''),
    );
    if (!marker) continue;
    const text = marker.textContent.trim();
    const number = /^([1-9]\d{0,8})[.)]$/.exec(text);
    const ordinal = number ? Number(number[1]) : null;
    const source = match && match[1] + '-' + match[3];
    if (identity !== source || stack[0]?.list !== p.previousElementSibling) stack.length = 0;
    const depth = match ? Number(match[2]) - 1 : -1;
    if (
      !source ||
      depth < 0 ||
      depth > stack.length ||
      (ordinal === null && !/^[\u2022\u25cf\u25cb\u25aa\u25e6\u2023*-]$/u.test(text))
    ) {
      // Keep unknown markers in their paragraph rather than guessing a sequence.
      fallback = true;
      stack.length = 0;
      continue;
    }
    identity = source;
    stack.length = Math.min(stack.length, depth + 1);
    let level = stack[depth];
    if (!level || level.next !== ordinal) {
      const list = document.createElement(ordinal === null ? 'ul' : 'ol');
      if (ordinal !== null) list.setAttribute('start', String(ordinal));
      if (depth) stack[depth - 1]!.list.lastElementChild!.append(list);
      else p.before(list);
      level = { list, next: ordinal };
      stack[depth] = level;
    }
    if (ordinal !== null) level.next = ordinal + 1;
    marker.remove();
    const item = document.createElement('li');
    level.list.append(item);
    item.append(p);
  }
  return fallback;
}
