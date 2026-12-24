import type { DocumentLinkParser } from './markdown-link.ts';
import { nodeViewCtx } from '@milkdown/core';
import type { Ctx } from '@milkdown/kit/ctx';
import type { EditorState, Transaction } from '@milkdown/kit/prose/state';
import { sinkListItem } from '@milkdown/kit/prose/schema-list';
import { Fragment, Slice } from '@milkdown/kit/prose/model';
import { closeHistory } from '@milkdown/kit/prose/history';
import { exitCode } from '@milkdown/kit/prose/commands';
import {
  Decoration,
  DecorationSet,
  type EditorView,
  type NodeViewConstructor,
} from '@milkdown/kit/prose/view';
import { exitTable } from './editor-table.ts';
import { cleanPaste, type PasteNotice } from './editor-paste.ts';
import { Plugin } from '@milkdown/kit/prose/state';
import { addRowAfter, goToNextCell, isInTable } from '@milkdown/kit/prose/tables';

// Milkdown 7.23 list-item-block restores a captured selection on the next
// animation frame. Keep one facade per editor so its per-view batching still
// works. A later user selection or document edit takes priority over a restore.
function guardListRestore(ctx: Ctx) {
  type Entry = [string, NodeViewConstructor];
  ctx.update(nodeViewCtx, (entries: Entry[]): Entry[] =>
    entries.map(([name, create]) => {
      if (name !== 'list_item') return [name, create];
      let facade: EditorView | undefined;
      let captured: WeakRef<EditorView['state']>;
      return [
        name,
        (node, view, getPos, decorations, inner) => {
          captured = new WeakRef(view.state);
          facade ??= new Proxy(view, {
            get(target, key) {
              if (key === 'dispatch')
                return (tr: Transaction) => {
                  if (tr.selectionSet && !tr.docChanged && captured.deref() !== target.state)
                    return;
                  target.dispatch(tr);
                };
              const value = Reflect.get(target, key, target);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
          return create(node, facade, getPos, decorations, inner);
        },
      ];
    }),
  );
}

export interface EditorUpdate {
  transaction: Transaction | null;
  previous: EditorState;
}

export function editorInput(
  ctx: Ctx,
  onUpdate: (update: EditorUpdate) => void,
  notifyPaste: (notice: PasteNotice) => void,
  onInput: (composing?: boolean) => void,
  openLink: (view: EditorView) => void,
  parseDocumentLink?: DocumentLinkParser,
) {
  guardListRestore(ctx);
  let lastTransaction: Transaction | null = null;
  let pastePending = false;
  return new Plugin({
    state: {
      init: () => null,
      apply(transaction) {
        lastTransaction = transaction;
        return null;
      },
    },
    view: () => ({
      update(view, previous) {
        const transaction = lastTransaction;
        lastTransaction = null;
        if (transaction?.docChanged && pastePending) {
          transaction.setMeta('paste', true).setMeta('uiEvent', 'paste');
        }
        if (view.state.doc !== previous.doc) onInput();
        onUpdate({ transaction, previous });
      },
    }),
    props: {
      decorations(state) {
        const { $from } = state.selection;
        for (let i = $from.depth; i > 0; i--) {
          const role = $from.node(i).type.spec.tableRole;
          if (role === 'cell' || role === 'header_cell')
            return DecorationSet.create(state.doc, [
              Decoration.node($from.before(i), $from.after(i), { class: 'space-current-cell' }),
            ]);
        }
        return null;
      },
      transformPasted(slice, view) {
        // Open block edges merge into the destination paragraph. Keep the
        // heading level and first/last list items when pasting into body text.
        const { content, openStart, openEnd } = slice;
        const { nodes } = view.state.schema;
        const { $from } = view.state.selection;
        const body = $from.depth === 1 && $from.parent.type === nodes.paragraph;
        const list = (type?: (typeof nodes)[string]) =>
          body && (type === nodes.ordered_list || type === nodes.bullet_list);
        const heading = content.firstChild?.type === nodes.heading;
        const start = heading || list(content.firstChild?.type) ? 0 : openStart;
        const end =
          (heading && content.childCount === 1) || list(content.lastChild?.type) ? 0 : openEnd;
        return start === openStart && end === openEnd ? slice : new Slice(content, start, end);
      },
      handleKeyDown(view, e) {
        if (
          !e.isComposing &&
          !view.composing &&
          !e.altKey &&
          !e.shiftKey &&
          (e.ctrlKey || e.metaKey)
        ) {
          const { state } = view;
          const { $from, $to } = state.selection;
          if (
            e.key.toLowerCase() === 'k' &&
            $from.sameParent($to) &&
            $from.parent.type.allowsMarkType(state.schema.marks.link!)
          ) {
            e.preventDefault();
            openLink(view);
            return true;
          }
          if (
            e.key === 'Enter' &&
            (exitTable(state, view.dispatch) || exitCode(state, view.dispatch))
          ) {
            e.preventDefault();
            return true;
          }
        }
        return false;
      },
      handleDOMEvents: {
        paste(view, e) {
          const data = e.clipboardData;
          if (!data || view.composing) return false;
          pastePending = true;
          queueMicrotask(() => {
            pastePending = false;
          });
          if (data.getData('text/html')) return false;
          const text = data.getData('text/plain').replace(/\r\n?/g, '\n');
          if (!text) return false;
          const { schema, selection, tr } = view.state;
          if (selection.$from.parent.type.spec.code || !text.includes('\n')) tr.insertText(text);
          else {
            const blocks = text
              .split('\n')
              .map((line) => schema.nodes.paragraph!.create(null, line ? schema.text(line) : null));
            tr.replaceSelection(new Slice(Fragment.fromArray(blocks), 1, 1));
          }
          e.preventDefault();
          view.dispatch(
            closeHistory(tr).setMeta('paste', true).setMeta('uiEvent', 'paste').scrollIntoView(),
          );
          return true;
        },
        input() {
          onInput();
          return false;
        },
        compositionstart() {
          onInput(true);
          return false;
        },
        compositionend() {
          onInput(false);
          return false;
        },
        keydown(view, e) {
          if (
            e.key !== 'Tab' ||
            e.shiftKey ||
            e.altKey ||
            e.ctrlKey ||
            e.metaKey ||
            e.isComposing ||
            view.composing
          )
            return false;
          const { state } = view;
          // Skip Crepe's catch-all four-space indent, leaving native focus traversal
          // intact. handleDOMEvents does not prevent default when it returns true.
          if (!isInTable(state)) {
            if (state.selection.$from.parent.type.spec.code) return false;
            return !sinkListItem(state.schema.nodes.list_item!)(state);
          }
          if (!state.selection.empty || goToNextCell(1)(state)) return false;
          if (!addRowAfter(state, view.dispatch)) return false;
          e.preventDefault();
          goToNextCell(1)(view.state, view.dispatch);
          return true;
        },
      },
      transformPastedHTML(html) {
        return cleanPaste(html, notifyPaste, parseDocumentLink);
      },
    },
  });
}
