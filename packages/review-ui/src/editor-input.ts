import { sinkListItem } from '@milkdown/kit/prose/schema-list';
import { Fragment, Slice } from '@milkdown/kit/prose/model';
import { closeHistory } from '@milkdown/kit/prose/history';
import { exitCode } from '@milkdown/kit/prose/commands';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/kit/prose/view';
import { exitTable } from './editor-table.ts';
import { cleanPaste } from './editor-paste.ts';
import { Plugin } from '@milkdown/kit/prose/state';
import { addRowAfter, goToNextCell, isInTable } from '@milkdown/kit/prose/tables';

export function editorInput(
  onUpdate: () => void,
  onFlatten: () => void,
  onInput: (composing?: boolean) => void,
  openLink: (view: EditorView) => void,
) {
  return new Plugin({
    view: () => ({
      update(view, previous) {
        if (view.state.doc !== previous.doc) onInput();
        onUpdate();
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
      transformPasted(slice) {
        // An open heading would merge into the preceding paragraph and lose its level.
        return slice.openStart && slice.content.firstChild?.type.name === 'heading'
          ? new Slice(slice.content, 0, slice.content.childCount === 1 ? 0 : slice.openEnd)
          : slice;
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
          if (!data || view.composing || data.getData('text/html')) return false;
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
        return cleanPaste(html, onFlatten);
      },
    },
  });
}
