import { EditorFloats } from './EditorFloats.tsx';
import { linkSchema } from '@milkdown/kit/preset/commonmark';
import type { Ctx } from '@milkdown/kit/ctx';
import { classifyLink, type DocumentLinkParser } from './markdown-link.ts';
import type { PasteNotice } from './editor-paste.ts';
import { EditorLink, linkTarget } from './editor-link.tsx';
import { tableView } from './editor-table.ts';
import { editorInput, type EditorUpdate } from './editor-input.ts';
import { imageAssetsPlugin, importImageFiles } from './editor-images.ts';
import type { ImageAssetClient } from './image-assets.ts';
import { EditorToolbar } from './EditorToolbar.tsx';
import { useState, useEffect, useLayoutEffect, useRef } from 'react';
import { browserDiagnostic } from '../../diagnostics/src/browser.ts';
import { CrepeBuilder } from '@milkdown/crepe/builder';
import { Plugin, Selection } from '@milkdown/kit/prose/state';
import { editorViewCtx, parserCtx } from '@milkdown/core';
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view';
import { DOMSerializer, type MarkSpec } from '@milkdown/kit/prose/model';
import { $prose } from '@milkdown/utils';
import { cursor } from '@milkdown/crepe/feature/cursor';
import { listItem } from '@milkdown/crepe/feature/list-item';
import { placeholder } from '@milkdown/crepe/feature/placeholder';
import '@milkdown/crepe/theme/common/prosemirror.css';
import '@milkdown/crepe/theme/common/reset.css';
import '@milkdown/crepe/theme/common/cursor.css';
import '@milkdown/crepe/theme/common/list-item.css';
import '@milkdown/crepe/theme/common/placeholder.css';
import '@milkdown/crepe/theme/classic.css';
import { readSourceSpans, sourceRangeToDom } from './markdown-dom.ts';
import type { SourceSpan } from './markdown-dom.ts';
import type { Suggestion } from '@cospace/review-core';
import type { Node as ProseNode, Schema } from '@milkdown/kit/prose/model';
import type { EditorView, Decoration as ProseDecoration } from '@milkdown/kit/prose/view';
import type { MutableRefObject } from 'react';

type EditorSurface = HTMLDivElement & {
  __spaceSourceSpans?: { source: string; root: Element; spans: SourceSpan[] };
  __spaceSuggestionRefresh?: () => void;
};
interface MilkdownContext {
  get(slice: typeof editorViewCtx): EditorView;
  get(slice: typeof parserCtx): (source: string) => ProseNode;
}

const NO_SUGGESTIONS: Suggestion[] = [];

/**
 * The suggestion is anchored after the last table row, so the insertion point
 * still belongs to the table even though it renders between blocks.
 */
function isAdjacentToTable(source: string, offset: number) {
  const previousBlock =
    source
      .slice(0, offset)
      .trimEnd()
      .split(/\n[ \t]*\n/)
      .at(-1) || '';
  const lines = previousBlock
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return (
    lines.length >= 2 &&
    lines.every((line) => /^\|.*\|$/.test(line)) &&
    lines.some((line) => /^\|?[ \t]*:?-{3,}:?[ \t]*(\|[ \t]*:?-{3,}:?[ \t]*)+\|?$/.test(line))
  );
}

/**
 * A lone `| a | b |` line is a paragraph to Markdown. Give it a header and a
 * separator so the parser returns the row node the document actually needs.
 */
function parseTableRow(
  parse: (source: string) => ProseNode | null,
  text: string,
): ProseNode | null {
  const lines = String(text)
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim());
  const line = lines[0];
  if (lines.length !== 1 || !line || !/^\s*\|.*\|\s*$/.test(line)) return null;
  const cells = line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
  if (cells.length < 2) return null;
  const header = cells.map((_, index) => `h${index + 1}`).join(' | ');
  const separator = cells.map(() => '---').join(' | ');
  const parsed = parse(`| ${header} |\n| ${separator} |\n| ${cells.join(' | ')} |`);
  const tableNode = parsed?.firstChild;
  return tableNode?.type.name === 'table' ? tableNode.child(1) : null;
}

function serializeInline(node: ProseNode, schema: Schema) {
  return DOMSerializer.fromSchema(schema).serializeFragment(node.content, {
    document: globalThis.document,
  });
}

function serializeBlock(node: ProseNode, schema: Schema) {
  return DOMSerializer.fromSchema(schema).serializeNode(node, { document: globalThis.document });
}

function suggestionWidget(
  item: Suggestion,
  kind: 'inline' | 'block',
  t: (key: string, vars?: Record<string, string | number>) => string,
) {
  const widget = document.createElement(kind === 'inline' ? 'span' : 'div');
  // Block previews keep the document's own layout: the wrapper paints nothing
  // and only the text inside is highlighted.
  widget.className = `${kind === 'inline' ? 'space-suggestion-insert' : 'space-suggestion-insert-block'}${item.status === 'conflicted' ? ' is-conflicted' : ''}`;
  widget.dataset.suggestionId = String(item.id);
  widget.setAttribute('aria-label', t('suggestion.addedLabel', { replacement: item.replacement }));
  return widget;
}

/** Highlight inserted text runs so a block preview never paints a second box. */
function highlightInsertedText(root: HTMLElement) {
  for (const leaf of root.querySelectorAll('p, td, th, h1, h2, h3, h4, h5, h6, li')) {
    if (leaf.querySelector('p, ul, ol, blockquote, table')) continue;
    if (!leaf.textContent.trim() || leaf.querySelector('.space-suggestion-insert')) continue;
    const span = document.createElement('span');
    span.className = 'space-suggestion-insert';
    while (leaf.firstChild) span.append(leaf.firstChild);
    leaf.append(span);
  }
}

/**
 * Crepe renders list items as flex rows with a label wrapper, so a plain
 * `<li>` from the serializer would sit on a different indent. Clone the
 * document's own item shape and swap in the suggested content.
 */
function buildListItemBlock(
  itemNode: ProseNode,
  schema: Schema,
  template: Element | null,
  label: string,
): HTMLElement {
  const block = (
    template ? template.cloneNode(true) : document.createElement('div')
  ) as HTMLElement;
  block.classList.add('space-suggestion-insert-item-block');
  const item = block.querySelector('li') || block.appendChild(document.createElement('li'));
  item.classList.add('space-suggestion-insert-item');
  const labelElement = block.querySelector('.label');
  if (labelElement) labelElement.textContent = label;
  const content = block.querySelector('.content-dom');
  if (content) {
    content.replaceChildren();
    itemNode.forEach((child) => content.append(serializeBlock(child, schema)));
  } else {
    item.replaceChildren();
    itemNode.forEach((child) => item.append(serializeBlock(child, schema)));
  }
  return block;
}

function labelNumber(item: Element | null | undefined) {
  const text = item?.querySelector('.label')?.textContent || '';
  const match = text.match(/(\d+)/);
  return match ? Number(match[1]) : null;
}

function findListBefore(
  doc: ProseNode,
  position: number,
  typeName: string,
): { node: ProseNode; pos: number } | null {
  let found: { node: ProseNode; pos: number } | null = null;
  doc.descendants((node, pos) => {
    if (node.type.name !== typeName) return;
    if (pos + node.nodeSize - 1 <= position) found = { node, pos };
  });
  return found;
}

function findListAt(
  doc: ProseNode,
  position: number,
  typeName: string,
): { node: ProseNode; pos: number } | null {
  const resolved = doc.resolve(position);
  for (let depth = resolved.depth; depth > 0; depth -= 1) {
    const node = resolved.node(depth);
    if (node.type.name === typeName) return { node, pos: resolved.before(depth) };
  }
  return null;
}

/**
 * Block widgets may only sit between top-level blocks. Pick the nearer edge of
 * the enclosing block so an insertion keeps its place in the document flow.
 */
function blockBoundaryPosition(doc: ProseNode, position: number) {
  const resolved = doc.resolve(position);
  if (resolved.depth === 0) return position;
  const start = resolved.before(1);
  const end = resolved.after(1);
  return position - start <= end - position ? start : end;
}

function suggestionPlugin(
  surface: EditorSurface,
  configRef: MutableRefObject<{
    markdown: string;
    suggestions: Suggestion[];
    t: (key: string, vars?: Record<string, string | number>) => string;
  } | null>,
  getParser: () => (source: string) => ProseNode,
  onReady: () => void,
) {
  // The editor context resolves the parser only after the document schema exists,
  // so read it lazily on the first decoration pass instead of at plugin setup.
  let parser: ((source: string) => ProseNode) | null = null;
  const parsedDocuments = new Map<string, ProseNode | null>();
  const parse = (source: string): ProseNode | null => {
    if (parsedDocuments.has(source)) return parsedDocuments.get(source) ?? null;
    try {
      parser ||= getParser();
      if (typeof parser !== 'function') return null;
      const parsed = parser(source);
      parsedDocuments.set(source, parsed);
      return parsed;
    } catch {
      // Keep a malformed replacement from suppressing every other suggestion.
      return null;
    }
  };
  let decorations = DecorationSet.empty;
  let destroyed = false;
  let attempts = 0;
  const refresh = (view: EditorView) => {
    const { markdown, suggestions, t } = configRef.current!;
    // Transactions and decoration updates can replace text nodes while the
    // Markdown source stays the same. Never map against an earlier DOM tree.
    delete surface.__spaceSourceSpans;
    const spans = readSourceSpans(surface, markdown);
    const next: ProseDecoration[] = [];
    for (const item of suggestions) {
      if (!['pending', 'conflicted'].includes(item.status)) continue;
      const mapped = sourceRangeToDom(spans, item.from, item.to);
      if (!mapped) continue;
      let from: number, to: number;
      try {
        from = view.posAtDOM(mapped.range.startContainer, mapped.range.startOffset);
        to = view.posAtDOM(mapped.range.endContainer, mapped.range.endOffset);
      } catch {
        continue;
      }
      if (item.expected && to > from) {
        next.push(
          Decoration.inline(
            from,
            to,
            {
              class: `space-suggestion-delete${item.status === 'conflicted' ? ' is-conflicted' : ''}`,
              'data-suggestion-id': String(item.id),
            },
            { inclusiveStart: false, inclusiveEnd: false },
          ),
        );
      }
      if (!item.replacement) continue;
      const key = `cospace-suggestion-${item.id}`;
      const rowNode = isAdjacentToTable(markdown, item.from)
        ? parseTableRow(parse, item.replacement)
        : null;
      if (rowNode) {
        const serializedRow = serializeBlock(rowNode, view.state.schema);
        if (!(serializedRow instanceof HTMLElement)) continue;
        const row = serializedRow;
        row.classList.add('space-suggestion-insert-row');
        row.dataset.suggestionId = String(item.id);
        // The insertion sits at the end of a row line, so anchor on the last
        // character of that line instead of the collapsed position at its end.
        const rowAnchor =
          item.from > 0 ? sourceRangeToDom(spans, item.from - 1, item.from) : mapped;
        const anchorNode = (rowAnchor || mapped).range.startContainer;
        const anchor =
          anchorNode.nodeType === 1 ? (anchorNode as Element) : anchorNode.parentElement;
        const currentRow = anchor?.closest('tr');
        const followingRow = currentRow?.nextElementSibling;
        let position: number | null = null;
        if (followingRow) {
          // `posAtDOM(row, 0)` is the start of the row's *content*; one position
          // earlier is the gap between rows, where a row widget belongs.
          try {
            position = view.posAtDOM(followingRow, 0) - 1;
          } catch {
            position = null;
          }
        }
        if (position === null) {
          const tableNodes: { node: ProseNode; at: number }[] = [];
          view.state.doc.descendants((node, at) => {
            if (node.type.name === 'table' && at < to) tableNodes.push({ node, at });
          });
          const tableNode = tableNodes.at(-1);
          if (tableNode) position = tableNode.at + tableNode.node.nodeSize - 1;
        }
        if (position !== null) next.push(Decoration.widget(position, row, { key, side: -1 }));
        continue;
      }
      const parsed = parse(item.replacement);
      const single = parsed && parsed.childCount === 1 ? (parsed.firstChild ?? null) : null;
      if (!single) {
        if (parsed && parsed.childCount > 1) {
          const widget = suggestionWidget(item, 'block', t);
          parsed.forEach((block) => widget.append(serializeBlock(block, view.state.schema)));
          highlightInsertedText(widget);
          const position = blockBoundaryPosition(view.state.doc, to);
          next.push(Decoration.widget(position, widget, { key, side: position === to ? 1 : -1 }));
          continue;
        }
        const widget = suggestionWidget(item, 'block', t);
        widget.textContent = item.replacement;
        next.push(Decoration.widget(to, widget, { key, side: 1 }));
        continue;
      }
      const resolved = view.state.doc.resolve(to);
      const insideTextblock =
        resolved.parent?.isTextblock &&
        resolved.parentOffset > 0 &&
        resolved.parentOffset < resolved.parent.content.size;
      // Text replacements stay inline; a pure insertion only stays inline when it
      // lands inside a paragraph instead of at a block edge.
      const inline = single.type.name === 'paragraph' && (item.expected ? true : insideTextblock);
      if (inline) {
        const widget = suggestionWidget(item, 'inline', t);
        widget.append(serializeInline(single, view.state.schema));
        next.push(Decoration.widget(to, widget, { key, side: 1 }));
        continue;
      }
      const isList = single.type.name === 'ordered_list' || single.type.name === 'bullet_list';
      if (isList) {
        const ordered = single.type.name === 'ordered_list';
        const pureInsertion = !item.expected || !item.expected.trim();
        // Prefer the list the insertion point already sits in, so a new step
        // joins that list instead of starting a second one with its own margin.
        const containing = findListAt(view.state.doc, to, single.type.name);
        const previous = findListBefore(view.state.doc, to, single.type.name);
        // Only continue a list that ends at the insertion point; a distant list
        // earlier in the document must not absorb an unrelated insertion.
        const adjacent =
          containing ||
          (previous && to - (previous.pos + previous.node.nodeSize - 1) <= 2 ? previous : null);
        // Appending one step continues the existing list, so the number and the
        // indent come from the document's own item markup.
        if (pureInsertion && adjacent && single.childCount === 1) {
          const listDom = view.nodeDOM(adjacent.pos);
          const listElement = listDom instanceof HTMLElement ? listDom : null;
          const template =
            listElement?.querySelector('.milkdown-list-item-block') ||
            listElement?.querySelector('li') ||
            null;
          // Skip our own preview blocks when a later refresh rebuilds the list.
          const wrappers = listElement
            ? [...listElement.children].filter(
                (child) => !child.classList.contains('space-suggestion-insert-item-block'),
              )
            : [];
          const lastItem = wrappers.at(-1)?.querySelector('li') || wrappers.at(-1) || null;
          const nextLabel = ordered
            ? `${(labelNumber(lastItem) ?? adjacent.node.childCount) + 1}.`
            : template?.querySelector('.label')?.textContent || '•';
          if (!single.firstChild) continue;
          const block = buildListItemBlock(
            single.firstChild,
            view.state.schema,
            template,
            nextLabel,
          );
          block.dataset.suggestionId = String(item.id);
          highlightInsertedText(block);
          next.push(
            Decoration.widget(adjacent.pos + adjacent.node.nodeSize - 1, block, { key, side: 1 }),
          );
          continue;
        }
        // A rewritten list becomes its own block, still built from the document's
        // list item markup so both lists share one indent and label style.
        const template = view.dom.querySelector(
          ordered ? '.milkdown-list-item-block' : '.milkdown-list-item-block',
        );
        const listDom = document.createElement(ordered ? 'ol' : 'ul');
        listDom.setAttribute('data-spread', 'false');
        const start = ordered ? (single.attrs.order ?? 1) : null;
        let index = 0;
        single.forEach((itemNode) => {
          const label = ordered
            ? `${(start ?? 1) + index}.`
            : template?.querySelector('.label')?.textContent || '•';
          const block = buildListItemBlock(itemNode, view.state.schema, template, label);
          block.dataset.suggestionId = String(item.id);
          listDom.append(block);
          index += 1;
        });
        const widget = suggestionWidget(item, 'block', t);
        widget.append(listDom);
        highlightInsertedText(widget);
        const position = blockBoundaryPosition(view.state.doc, to);
        next.push(Decoration.widget(position, widget, { key, side: position === to ? 1 : -1 }));
        continue;
      }
      // Lists, blockquotes and other blocks keep their own nodes so the preview
      // uses the same schema and styles as the edited document.
      const widget = suggestionWidget(item, 'block', t);
      widget.append(serializeBlock(single, view.state.schema));
      highlightInsertedText(widget);
      const position = blockBoundaryPosition(view.state.doc, to);
      next.push(Decoration.widget(position, widget, { key, side: position === to ? 1 : -1 }));
    }
    decorations = DecorationSet.create(view.state.doc, next);
    view.dispatch(view.state.tr.setMeta('cospace-suggestion-decorations', true));
    delete surface.__spaceSourceSpans;
    const paper = surface.closest('.space-paper');
    if (paper) delete (paper as EditorSurface).__spaceSourceSpans;
    readSourceSpans(surface, markdown);
    onReady?.();
  };
  return new Plugin({
    props: { decorations: () => decorations },
    view(view) {
      const run = () => {
        if (destroyed) return;
        // Wait for the schema/parser to be registered before the first pass.
        if (!parser && attempts < 10) {
          attempts += 1;
          setTimeout(run, 16);
          return;
        }
        refresh(view);
      };
      queueMicrotask(run);
      const requestRefresh = () => queueMicrotask(run);
      surface.__spaceSuggestionRefresh = requestRefresh;
      return {
        destroy() {
          destroyed = true;
          if (surface.__spaceSuggestionRefresh === requestRefresh)
            delete surface.__spaceSuggestionRefresh;
        },
      };
    },
  });
}

// Milkdown strips trailing spaces even in untouched paragraphs. Only
// restore matching lines if they preserve the serialized document structure.
// Lists, HTML and other structural rewrites stay with the Markdown serializer.
function preserveLineEndings(source: string, next: string, parse: (text: string) => ProseNode) {
  const original = source.split(/\r?\n/);
  const lines = next.split('\n');
  const candidate = lines
    .map((line, i) => {
      const raw = original[i];
      return raw !== undefined && raw.trimEnd() === line ? raw : line;
    })
    .join(source.includes('\r\n') ? '\r\n' : '\n');
  if (candidate === next) return next;
  try {
    return parse(candidate).eq(parse(next)) ? candidate : next;
  } catch {
    return next;
  }
}

/**
 * Crepe's virtual caret spans the font box, which is centered in the line box
 * but taller than the visible glyphs. Center it on the current block's text
 * size so it reads as aligned with the input line instead of hanging below it.
 * The caret lives inside the zoomed document stage, so viewport measurements
 * must be converted back to the offset parent's local CSS pixels.
 */
function alignVirtualCursor(view: EditorView, zoom: number) {
  if (view.isDestroyed || !view.state.selection.empty) return;
  const cursor = view.dom.querySelector<HTMLElement>(':scope > .prosemirror-virtual-cursor');
  if (!cursor) return;
  const head = view.state.selection.$head;
  let block: HTMLElement | null = null;
  try {
    const at = view.domAtPos(head.pos);
    const candidate = at.node instanceof HTMLElement ? at.node : at.node.parentElement;
    if (candidate && candidate !== view.dom && view.dom.contains(candidate)) block = candidate;
    if (!block && head.depth > 0) {
      const nodeDom = view.nodeDOM(head.before());
      if (nodeDom instanceof HTMLElement) block = nodeDom;
    }
    if (!block) {
      let node: Node | null = at.node;
      while (node && node !== view.dom) {
        if (node instanceof HTMLElement) {
          block = node;
          break;
        }
        node = node.parentNode;
      }
    }
  } catch {
    return;
  }
  if (!block) return;
  const fontSize = Number.parseFloat(getComputedStyle(block).fontSize);
  if (!Number.isFinite(fontSize) || fontSize <= 0) return;
  const rect = view.coordsAtPos(head.pos);
  const parent = cursor.offsetParent instanceof HTMLElement ? cursor.offsetParent : view.dom;
  const parentRect = parent.getBoundingClientRect();
  const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  const height = (rect.bottom - rect.top) / scale;
  cursor.style.height = `${fontSize}px`;
  cursor.style.left = `${(rect.left - parentRect.left) / scale - parent.clientLeft}px`;
  cursor.style.top = `${(rect.top - parentRect.top) / scale - parent.clientTop + (height - fontSize) / 2}px`;
}

function alignedCursorPlugin(getZoom: () => number) {
  return new Plugin({
    view(view) {
      let frame = 0;
      const align = () => {
        frame = 0;
        alignVirtualCursor(view, getZoom());
      };
      const schedule = () => {
        if (!frame) frame = requestAnimationFrame(align);
      };
      const observer = new ResizeObserver(schedule);
      observer.observe(view.dom);
      document.addEventListener('selectionchange', schedule);
      return {
        update: schedule,
        destroy() {
          observer.disconnect();
          document.removeEventListener('selectionchange', schedule);
          if (frame) cancelAnimationFrame(frame);
        },
      };
    },
  });
}

type ToolbarBinding = Omit<React.ComponentProps<typeof EditorToolbar>, 't'>;
interface MarkdownEditorProps {
  parseDocumentLink?: DocumentLinkParser;
  markdown: string;
  editorRef: React.MutableRefObject<{
    getMarkdown(): string;
    waitForPending?(): Promise<void>;
    focus?(): void;
  } | null>;
  onChange(markdown: string): void;
  onInputPending?(): void;
  onDecorationsReady?(): void;
  onEditorReady?(): void;
  onToolbar?: (toolbar: ToolbarBinding | null) => void;
  t(key: string, vars?: Record<string, string | number>): string;
  readOnly?: boolean;
  assetImages?: ImageAssetClient | null;
  suggestions?: Suggestion[];
  autoFocus?: boolean;
  zoom?: number;
}
export function MarkdownEditor({
  parseDocumentLink,
  markdown,
  editorRef,
  onChange,
  onInputPending,
  onDecorationsReady,
  onEditorReady,
  onToolbar,
  t,
  readOnly = false,
  assetImages = null,
  suggestions = [],
  autoFocus = false,
  zoom = 1,
}: MarkdownEditorProps) {
  const parserRef = useRef(parseDocumentLink);
  parserRef.current = parseDocumentLink;
  const assetImagesRef = useRef(assetImages);
  assetImagesRef.current = assetImages;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const viewRef = useRef<EditorView | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imagePickerTargetRef = useRef<{
    from: number;
    to: number;
    doc: EditorView['state']['doc'];
    view: EditorView;
  } | null>(null);
  const trackPendingRef = useRef<((task: Promise<void>) => void) | null>(null);
  const [imageError, setImageError] = useState('');
  const [notice, setNotice] = useState<PasteNotice | null>(null);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  const [target, setTarget] = useState<ReturnType<typeof linkTarget>>(null);
  const [toolbar, setToolbar] = useState<ToolbarBinding | null>(null);
  const rootRef = useRef<EditorSurface | null>(null);
  const configRef = useRef<{
    markdown: string;
    suggestions: Suggestion[];
    t: MarkdownEditorProps['t'];
  } | null>(null);
  const syncRef = useRef<((markdown: string) => void) | null>(null);

  const callbacksRef = useRef({ onChange, onInputPending, onDecorationsReady, onEditorReady, t });
  callbacksRef.current = { onChange, onInputPending, onDecorationsReady, onEditorReady, t };
  const activeSuggestions = readOnly ? suggestions : NO_SUGGESTIONS;
  configRef.current = { markdown, suggestions: activeSuggestions, t };

  useEffect(() => {
    let cancelled = false;
    let ready = false;
    let composing = false;
    let delivery: ReturnType<typeof setTimeout> | undefined;
    let created = false;
    let releaseSelectionGuard: (() => void) | undefined;
    let builder: CrepeBuilder | null = null;

    const initialize = async () => {
      const initialMarkdown = configRef.current!.markdown;
      if (!rootRef.current) return;
      builder = new CrepeBuilder({ root: rootRef.current, defaultValue: initialMarkdown });
      builder.setReadonly(readOnly);
      const parseResource = (href: string) => parserRef.current?.(href) ?? null;
      // ProseMirror uses the schema serializer for both the editor DOM and
      // clipboard HTML. Milkdown's default serializer blanks custom schemes.
      builder.editor.config((ctx: Ctx) => {
        ctx.update(
          linkSchema.key,
          (previous: (ctx: Ctx) => MarkSpec) =>
            (context: Ctx): MarkSpec => {
              const spec = previous(context);
              return {
                ...spec,
                toDOM(mark, inline) {
                  const target = classifyLink(String(mark.attrs.href ?? ''), parseResource);
                  if (target.kind === 'blocked') return ['span', 0];
                  if (target.kind === 'document')
                    return ['a', { href: target.href, title: mark.attrs.title }, 0];
                  return spec.toDOM!(mark, inline);
                },
              };
            },
        );
      });
      if (readOnly)
        builder.editor.use(
          $prose((ctx) =>
            suggestionPlugin(
              rootRef.current!,
              configRef,
              () => ctx.get(parserCtx),
              () => callbacksRef.current.onDecorationsReady?.(),
            ),
          ),
        );
      builder.editor.use($prose(() => new Plugin({ props: { nodeViews: { table: tableView } } })));
      builder
        .addFeature(cursor)
        .addFeature(listItem)
        .addFeature(placeholder, {
          text: callbacksRef.current.t('edit.placeholder'),
          mode: 'block',
        });
      builder.editor.use($prose(() => alignedCursorPlugin(() => zoomRef.current)));
      const pendingImports = new Set<Promise<void>>();
      // Protect the draft synchronously. Only serialization is debounced.
      const changed = (composition?: boolean) => {
        if (cancelled || !ready) return;
        if (composition !== undefined) composing = composition;
        clearTimeout(delivery);
        callbacksRef.current.onInputPending?.();
        // Pending image bytes are an unfinished input intent too. Do not let a
        // debounced serialization clear the session's inputPending state until
        // every import has either been inserted or explicitly canceled.
        if (composing || pendingImports.size > 0) return;
        delivery = setTimeout(() => {
          if (cancelled || composing || view.composing || pendingImports.size > 0) return;
          const content = snapshot();
          if (content !== null) callbacksRef.current.onChange(content);
        }, 200);
      };
      const waitForPending = async () => {
        while (pendingImports.size > 0) await Promise.allSettled([...pendingImports]);
      };
      const trackPending = (task: Promise<void>) => {
        if (cancelled) return;
        clearTimeout(delivery);
        const tracked = task
          .catch(() => {})
          .finally(() => {
            pendingImports.delete(tracked);
            if (!cancelled) {
              callbacksRef.current.onInputPending?.();
              changed();
            }
          });
        pendingImports.add(tracked);
        callbacksRef.current.onInputPending?.();
      };
      trackPendingRef.current = trackPending;
      const observers = new Set<(update?: EditorUpdate) => void>();
      if (!readOnly)
        builder.editor.use(
          $prose((ctx) =>
            editorInput(
              ctx,
              (update) => observers.forEach((fn) => fn(update)),
              setNotice,
              changed,
              (v) => setTarget(linkTarget(v)),
              parseResource,
            ),
          ),
        );
      builder.editor.use(
        $prose(() =>
          imageAssetsPlugin(
            assetImagesRef.current ?? null,
            callbacksRef.current.t,
            (message) => setImageError(message),
            trackPending,
          ),
        ),
      );
      await builder.create();
      created = true;
      if (cancelled) {
        await builder.destroy();
        created = false;
        return;
      }
      if (autoFocus && !readOnly)
        builder!.editor.action((ctx: MilkdownContext) => {
          const view = ctx.get(editorViewCtx);
          const { doc, schema } = view.state;
          const lastChild = doc.lastChild;
          const paragraph = schema.nodes.paragraph;
          if (!lastChild || lastChild.type !== paragraph || lastChild.content.size > 0) {
            if (!paragraph) throw new Error('The Markdown schema is missing paragraphs.');
            view.dispatch(view.state.tr.insert(doc.content.size, paragraph.create()));
          }
        });
      ready = true;
      // The debounced Markdown listener can still be pending on exit.
      // Preserve original bytes for untouched or fully undone documents.
      const view = builder.editor.action((ctx: MilkdownContext) => ctx.get(editorViewCtx));
      viewRef.current = view;
      // ProseMirror installs this one-shot document listener for invisible
      // selections (e.g. table cells). Destroy can precede the next selection
      // change, leaving the detached view retained. Only release our own guard.
      releaseSelectionGuard = () => {
        const input = (view as unknown as { input?: { hideSelectionGuard?: EventListener } }).input;
        const guard = input?.hideSelectionGuard;
        if (typeof guard === 'function')
          view.dom.ownerDocument.removeEventListener('selectionchange', guard);
      };
      if (!readOnly)
        setToolbar({
          openLink: () => setTarget(linkTarget(view)),
          onInsertImage: () => {
            imagePickerTargetRef.current = {
              from: view.state.selection.from,
              to: view.state.selection.to,
              doc: view.state.doc,
              view,
            };
            fileInputRef.current?.click();
          },
          view,
          ctx: builder.editor.ctx,
          subscribe(fn) {
            observers.add(fn);
            return () => {
              observers.delete(fn);
            };
          },
        });
      const parse = builder.editor.action((ctx: MilkdownContext) => ctx.get(parserCtx));
      let baseline = view.state.doc;
      let baselineText = initialMarkdown;
      let published = initialMarkdown;
      let captured = baseline;
      const snapshot = () => {
        if (cancelled || composing || view.composing) return null;
        if (captured !== view.state.doc) {
          published = view.state.doc.eq(baseline)
            ? baselineText
            : preserveLineEndings(baselineText, builder!.getMarkdown(), parse);
          captured = view.state.doc;
        }
        clearTimeout(delivery);
        return published;
      };
      editorRef.current = Object.assign(builder, { snapshot, waitForPending });
      // Editable drafts are keyed by session and clean rebase. Their own
      // delayed Markdown echo must never be parsed back into the live view.
      const syncDocument = (nextMarkdown: string) => {
        if (!created || cancelled) return;
        if (
          !readOnly &&
          (published === nextMarkdown || composing || view.composing || captured !== view.state.doc)
        )
          return;
        try {
          const nextDoc = parse(nextMarkdown);
          if (nextDoc) {
            ready = false;
            const currentDoc = view.state.doc;
            const start = currentDoc.content.findDiffStart(nextDoc.content);
            if (start !== null) {
              const end = currentDoc.content.findDiffEnd(nextDoc.content);
              if (end) {
                view.dispatch(
                  view.state.tr
                    .replace(start, end.a, nextDoc.slice(start, end.b))
                    .setMeta('addToHistory', false),
                );
              }
            }
            baseline = captured = view.state.doc;
            baselineText = published = nextMarkdown;
          }
        } catch {
          // A parser failure leaves the current view intact; the next document
          // update can retry without destroying the editor instance.
        } finally {
          ready = true;
          rootRef.current?.__spaceSuggestionRefresh?.();
        }
      };
      syncRef.current = syncDocument;
      if (configRef.current!.markdown !== initialMarkdown)
        syncDocument(configRef.current!.markdown);
      if (autoFocus && !readOnly)
        builder!.editor.action((ctx: MilkdownContext) => {
          const view = ctx.get(editorViewCtx);
          const end = view.state.doc.content.size - 1;
          view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(end), 1)));
          view.focus();
        });
      callbacksRef.current.onEditorReady?.();
    };

    initialize().catch((_error) => {
      if (!cancelled) {
        browserDiagnostic('ui.editor.failure', {
          level: 'error',
          errorCode: 'INTERNAL_ERROR',
          outcome: 'failure',
        });
      }
    });

    return () => {
      cancelled = true;
      clearTimeout(delivery);
      ready = false;
      syncRef.current = null;
      if (editorRef.current === builder) editorRef.current = null;
      trackPendingRef.current = null;
      viewRef.current = null;
      releaseSelectionGuard?.();
      if (builder && created) void builder.destroy();
    };
  }, [readOnly, autoFocus]);

  useLayoutEffect(() => {
    syncRef.current?.(markdown);
  }, [markdown, activeSuggestions]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (view) alignVirtualCursor(view, zoom);
  }, [zoom]);

  useLayoutEffect(() => {
    if (!onToolbar || !toolbar || readOnly) return;
    onToolbar(toolbar);
    return () => onToolbar(null);
  }, [toolbar, onToolbar, readOnly]);
  return (
    <>
      {!onToolbar && toolbar && !readOnly && <EditorToolbar {...toolbar} t={t} />}
      <div
        ref={rootRef}
        className={`space-milkdown-root${readOnly ? ' is-readonly' : ''}`}
        aria-label={t('edit.contentLabel')}
      />
      {!onToolbar && toolbar && !readOnly && !target && <EditorFloats {...toolbar} t={t} />}
      {target && !readOnly && (
        <EditorLink
          target={target}
          parseDocumentLink={parseDocumentLink}
          t={t}
          close={() => {
            setTarget(null);
            if (!target.view.isDestroyed) target.view.focus();
          }}
        />
      )}
      {notice && (
        <div className="space-paste-notice" role="status">
          {[
            notice.tables && t('format.flattened'),
            notice.links && t('format.linkFallback'),
            notice.lists && t('format.listFallback'),
          ]
            .filter(Boolean)
            .join(' ')}{' '}
          <button type="button" onClick={() => setNotice(null)}>
            {t('dialog.close')}
          </button>
        </div>
      )}
      {imageError && (
        <div className="space-paste-notice is-error" role="alert">
          {imageError}{' '}
          <button type="button" onClick={() => setImageError('')}>
            {t('dialog.close')}
          </button>
        </div>
      )}
      {!readOnly && (
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          multiple
          hidden
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []).filter((file) =>
              file.type.startsWith('image/'),
            );
            event.currentTarget.value = '';
            if (!files.length || !viewRef.current || !assetImagesRef.current) return;
            const target = imagePickerTargetRef.current ?? undefined;
            imagePickerTargetRef.current = null;
            const task = importImageFiles(
              viewRef.current,
              files,
              assetImagesRef.current,
              callbacksRef.current.t,
              (message) => setImageError(message),
              target,
            );
            if (trackPendingRef.current) trackPendingRef.current(task);
            else void task;
          }}
        />
      )}
    </>
  );
}
