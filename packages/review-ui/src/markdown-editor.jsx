import { useEffect, useRef } from 'react';
import { CrepeBuilder } from '@milkdown/crepe/builder';
import { Plugin, Selection } from '@milkdown/kit/prose/state';
import { editorViewCtx, parserCtx } from '@milkdown/kit/core';
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view';
import { DOMSerializer } from '@milkdown/kit/prose/model';
import { $prose } from '@milkdown/kit/utils';
import { blockEdit } from '@milkdown/crepe/feature/block-edit';
import { cursor } from '@milkdown/crepe/feature/cursor';
import { linkTooltip } from '@milkdown/crepe/feature/link-tooltip';
import { listItem } from '@milkdown/crepe/feature/list-item';
import { placeholder } from '@milkdown/crepe/feature/placeholder';
import { table } from '@milkdown/crepe/feature/table';
import { topBar } from '@milkdown/crepe/feature/top-bar';
import '@milkdown/crepe/theme/common/prosemirror.css';
import '@milkdown/crepe/theme/common/reset.css';
import '@milkdown/crepe/theme/common/block-edit.css';
import '@milkdown/crepe/theme/common/cursor.css';
import '@milkdown/crepe/theme/common/link-tooltip.css';
import '@milkdown/crepe/theme/common/list-item.css';
import '@milkdown/crepe/theme/common/placeholder.css';
import '@milkdown/crepe/theme/common/top-bar.css';
import '@milkdown/crepe/theme/common/table.css';
import '@milkdown/crepe/theme/classic.css';
import { readSourceSpans, sourceRangeToDom } from './markdown-dom.js';

const NO_SUGGESTIONS = [];

function emptyOrderedMarker(source, item) {
  if (item.expected?.trim()) return null;
  const prefix = source.slice(0, item.from);
  const match = prefix.match(/(?:^|\n)[ \t]*(\d+[.)])[ \t]*(?:\r?\n[ \t]*)*$/);
  return match ? { marker: match[1], from: item.from - match[0].length } : null;
}

function orderedMarkerBody(source, item, replacement) {
  const marker = emptyOrderedMarker(source, item);
  if (!marker) return null;
  const repeated = replacement.match(/^(\d+[.)])[ \t]*(?:\r?\n[ \t]*|(?=\S))/);
  if (!repeated || repeated[1] !== marker.marker) return null;
  return replacement.slice(repeated[0].length).replace(/^(?:[ \t]*\r?\n)+/, '');
}

function isAdjacentToTable(source, offset) {
  const previousBlock = source.slice(0, offset).trimEnd().split(/\n[ \t]*\n/).at(-1) || '';
  const lines = previousBlock.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return lines.length >= 2 && lines.every(line => /^\|.*\|$/.test(line))
    && lines.some(line => /^\|?[ \t]*:?-{3,}:?[ \t]*(\|[ \t]*:?-{3,}:?[ \t]*)+\|?$/.test(line));
}

function emptyOrderedItemPosition(doc, nearPosition) {
  let candidate = null;
  doc.descendants((node, position) => {
    if (node.type.name !== 'list_item' || node.textContent.trim() || position < nearPosition - 1) return;
    const resolved = doc.resolve(position + 1);
    let ordered = false;
    for (let depth = resolved.depth; depth > 0; depth -= 1) {
      if (resolved.node(depth).type.name === 'ordered_list') { ordered = true; break; }
    }
    if (ordered) candidate = position + 2;
  });
  return candidate;
}

function parseInsertedTableRow(parser, replacement) {
  const lines = replacement.trim().split(/\r?\n/).filter(line => line.trim());
  if (lines.length !== 1 || !/^\s*\|.*\|\s*$/.test(lines[0])) return null;
  const cells = lines[0].trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
  if (cells.length < 2) return null;
  const header = cells.map((_, index) => `h${index + 1}`).join(' | ');
  const separator = cells.map(() => '---').join(' | ');
  const parsed = parser(`| ${header} |\n| ${separator} |\n| ${cells.join(' | ')} |`);
  const table = parsed.firstChild;
  return table?.type.name === 'table' ? table.child(1) : null;
}

function serializeNode(node, schema) {
  const documentRef = globalThis.document;
  const fragment = DOMSerializer.fromSchema(schema).serializeFragment(node.content, { document: documentRef });
  return fragment;
}

function inlineSuggestionWidget(parser, schema, text, item) {
  const parsed = parser(text);
  const paragraph = parsed?.childCount === 1 && parsed.firstChild.type.name === 'paragraph' ? parsed.firstChild : null;
  const widget = document.createElement('span');
  widget.className = `space-suggestion-insert${item.status === 'conflicted' ? ' is-conflicted' : ''}`;
  widget.dataset.suggestionId = String(item.id);
  widget.setAttribute('aria-label', `建议新增：${text}`);
  if (paragraph) widget.append(serializeNode(paragraph, schema));
  else widget.textContent = text;
  return widget;
}

function blockSuggestionWidget(parser, schema, text, item) {
  const parsed = parser(text);
  const widget = document.createElement('div');
  widget.className = `space-suggestion-insert space-suggestion-insert-block${item.status === 'conflicted' ? ' is-conflicted' : ''}`;
  widget.dataset.suggestionId = String(item.id);
  widget.setAttribute('aria-label', `建议新增：${text}`);
  if (parsed) widget.append(serializeNode(parsed, schema));
  else widget.textContent = text;
  return widget;
}

function suggestionPlugin(surface, markdown, suggestions, parser, onReady) {
  // Milkdown's parser reads its context when called. Capture every document the
  // decorations need while $prose is being constructed; Decoration widgets are
  // refreshed later, after that context has left its plugin scope.
  const parsedDocuments = new Map();
  let parserFailed = false;
  const parse = source => {
    if (!parsedDocuments.has(source)) {
      if (parserFailed) {
        parsedDocuments.set(source, null);
      } else {
        try {
          parsedDocuments.set(source, parser(source));
        } catch {
          // Milkdown's parser keeps mutable stack state. A malformed replacement
          // must not abort plugin creation or poison every later suggestion.
          parserFailed = true;
          parsedDocuments.set(source, null);
        }
      }
    }
    return parsedDocuments.get(source);
  };
  const tableRows = new Map();
  for (const item of suggestions) {
    if (!item.replacement) continue;
    parse(item.replacement);
    const orderedBody = orderedMarkerBody(markdown, item, item.replacement);
    if (orderedBody !== null) parse(orderedBody);
    try {
      const row = parseInsertedTableRow(parse, orderedBody ?? item.replacement);
      if (row) tableRows.set(item.id, row);
    } catch {
      // The replacement widget below still renders its text if structural
      // parsing fails; keep one malformed row from suppressing all decorations.
    }
  }
  let decorations = DecorationSet.empty;
  let destroyed = false;
  const refresh = view => {
    const spans = readSourceSpans(surface, markdown);
    const next = [];
    for (const item of suggestions) {
      if (!['pending', 'conflicted'].includes(item.status)) continue;
      const mapped = sourceRangeToDom(spans, item.from, item.to);
      if (!mapped) continue;
      let from, to;
      try {
        from = view.posAtDOM(mapped.range.startContainer, mapped.range.startOffset);
        to = view.posAtDOM(mapped.range.endContainer, mapped.range.endOffset);
      } catch { continue; }
      if (item.expected && to > from) {
        next.push(Decoration.inline(from, to, {
          class: `space-suggestion-delete${item.status === 'conflicted' ? ' is-conflicted' : ''}`,
          'data-suggestion-id': String(item.id),
        }, { inclusiveStart: false, inclusiveEnd: false }));
      }
      if (item.replacement) {
        const orderedBody = orderedMarkerBody(markdown, item, item.replacement);
        const replacement = orderedBody ?? item.replacement;
        const tableRow = tableRows.get(item.id);
        if (tableRow && isAdjacentToTable(markdown, item.from)) {
          let target = null;
          view.state.doc.descendants((node, position) => {
            if (node.type.name === 'table' && position < to) target = { node, position };
          });
          if (target) {
            const row = DOMSerializer.fromSchema(view.state.schema).serializeNode(tableRow);
            row.classList.add('space-suggestion-insert-row');
            row.dataset.suggestionId = String(item.id);
            for (const cell of row.querySelectorAll('td')) {
              cell.classList.add('space-suggestion-insert');
              cell.dataset.suggestionId = String(item.id);
            }
            const rowPosition = target.position + target.node.nodeSize - 1;
            next.push(Decoration.widget(rowPosition, row, { key: `cospace-suggestion-${item.id}`, side: -1 }));
          } else {
            next.push(Decoration.widget(to, blockSuggestionWidget(parse, view.state.schema, replacement, item), { key: `cospace-suggestion-${item.id}`, side: 1 }));
          }
        } else if (orderedBody !== null) {
          const emptyItemPosition = emptyOrderedItemPosition(view.state.doc, to);
          if (emptyItemPosition !== null) {
            next.push(Decoration.widget(emptyItemPosition, inlineSuggestionWidget(parse, view.state.schema, orderedBody, item), { key: `cospace-suggestion-${item.id}`, side: 1 }));
          } else {
            const position = view.state.doc.resolve(to).before(1);
            next.push(Decoration.widget(position, blockSuggestionWidget(parse, view.state.schema, item.replacement, item), { key: `cospace-suggestion-${item.id}`, side: -1 }));
          }
        } else {
          const parsed = parse(replacement);
          const isInline = !parsed || (parsed.childCount === 1 && parsed.firstChild.type.name === 'paragraph');
          const insertion = isInline
            ? inlineSuggestionWidget(parse, view.state.schema, replacement, item)
            : blockSuggestionWidget(parse, view.state.schema, replacement, item);
          let position = to;
          if (!isInline) {
            const resolved = view.state.doc.resolve(to);
            for (let depth = resolved.depth; depth > 0; depth -= 1) {
              const block = resolved.node(depth);
              if (!block.isBlock) continue;
              const start = resolved.before(depth), end = resolved.after(depth);
              if (to - start <= 1) position = start;
              else if (end - to <= 1) position = end;
              break;
            }
          }
          next.push(Decoration.widget(position, insertion, { key: `cospace-suggestion-${item.id}`, side: position === to ? 1 : -1 }));
        }
      }
    }
    decorations = DecorationSet.create(view.state.doc, next);
    view.dispatch(view.state.tr.setMeta('cospace-suggestion-decorations', true));
    delete surface.__spaceSourceSpans;
    readSourceSpans(surface, markdown);
    onReady?.();
  };
  return new Plugin({
    props: { decorations: () => decorations },
    view(view) {
      queueMicrotask(() => { if (!destroyed) refresh(view); });
      return { destroy() { destroyed = true; } };
    },
  });
}

export function MarkdownEditor({ markdown, editorRef, onChange, onDecorationsReady, onEditorReady, toolbarHostRef = null, t, readOnly = false, suggestions = [], autoFocus = false }) {
  const rootRef = useRef(null);
  const callbacksRef = useRef({ onChange, onDecorationsReady, onEditorReady, t });
  callbacksRef.current = { onChange, onDecorationsReady, onEditorReady, t };
  const activeSuggestions = readOnly ? suggestions : NO_SUGGESTIONS;

  useEffect(() => {
    let cancelled = false;
    let ready = false;
    let created = false;
    let builder;

    const initialize = async () => {
      builder = new CrepeBuilder({ root: rootRef.current, defaultValue: markdown });
      builder.setReadonly(readOnly);
      if (activeSuggestions.length) builder.editor.use($prose(ctx => suggestionPlugin(rootRef.current, markdown, activeSuggestions, ctx.get(parserCtx), () => callbacksRef.current.onDecorationsReady?.())));
      builder
        .addFeature(cursor)
        .addFeature(listItem)
        .addFeature(linkTooltip)
        .addFeature(blockEdit)
        .addFeature(topBar)
        .addFeature(table)
        .addFeature(placeholder, { text: callbacksRef.current.t('edit.placeholder'), mode: 'block' });
      builder.on(listener => listener.markdownUpdated((_ctx, next, previous) => {
        if (ready && next !== previous) callbacksRef.current.onChange();
      }));
      await builder.create();
      const toolbarElement=rootRef.current?.querySelector('.milkdown-top-bar');
      if(toolbarElement&&toolbarHostRef?.current&&!toolbarHostRef.current.contains(toolbarElement))toolbarHostRef.current.append(toolbarElement);
      created = true;
      if (cancelled) {
        await builder.destroy();
        created = false;
        return;
      }
      if (autoFocus && !readOnly) builder.editor.action(ctx => {
        const view = ctx.get(editorViewCtx);
        const { doc, schema } = view.state;
        if (doc.lastChild?.type !== schema.nodes.paragraph || doc.lastChild.content.size > 0) {
          view.dispatch(view.state.tr.insert(doc.content.size, schema.nodes.paragraph.create()));
        }
      });
      ready = true;
      editorRef.current = builder;
      if (autoFocus && !readOnly) builder.editor.action(ctx => {
        const view = ctx.get(editorViewCtx);
        const end = view.state.doc.content.size - 1;
        view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(end), 1)));
        view.focus();
      });
      callbacksRef.current.onEditorReady?.();
    };

    initialize().catch(error => {
      if (!cancelled) {
        console.error('Milkdown editor initialization failed', error);
      }
    });

    return () => {
      cancelled = true;
      ready = false;
      if (editorRef.current === builder) editorRef.current = null;
      if (builder && created) void builder.destroy();
    };
  }, [readOnly, markdown, activeSuggestions, autoFocus]);

  return <div ref={rootRef} className={`space-milkdown-root${readOnly ? ' is-readonly' : ''}`} aria-label={t('edit.contentLabel')} />;
}
