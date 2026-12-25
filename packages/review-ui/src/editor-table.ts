import {
  isInTable,
  selectedRect,
  addRowBefore,
  addRowAfter,
  addColumnBefore,
  addColumnAfter,
  deleteColumn,
  deleteRow,
} from '@milkdown/kit/prose/tables';
import type { Command, EditorState } from '@milkdown/kit/prose/state';
import { closeHistory } from '@milkdown/kit/prose/history';
import { textSelectionAt } from './editor-selection.ts';

// GFM still owns parsing and editing. Keep the scroll container, with all
// interactive controls outside the contenteditable tree.
export function tableView() {
  const dom = document.createElement('div');
  dom.className = 'milkdown-table-block';
  const contentDOM = dom.appendChild(document.createElement('table')).createTBody();
  return { dom, contentDOM };
}

export const exitTable: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  if (dispatch) {
    const { tableStart, table } = selectedRect(state);
    const pos = tableStart + table.nodeSize - 1;
    const tr = state.tr;
    if (!state.doc.nodeAt(pos)?.isTextblock) tr.insert(pos, state.schema.nodes.paragraph!.create());
    dispatch(tr.setSelection(textSelectionAt(tr.doc, pos + 1)).scrollIntoView());
  }
  return true;
};
export function tableTools(state: EditorState, t: (key: string) => string) {
  if (!isInTable(state)) return [];
  const { top, bottom, left, right, map } = selectedRect(state);
  function action(
    axis: 'row' | 'column' | 'exit',
    label: string,
    command: Command,
    enabled = true,
  ) {
    const cmd: Command = (s, dispatch) =>
      enabled && command(s, dispatch ? (tr) => dispatch(closeHistory(tr)) : undefined);
    return { axis, label, cmd, Icon: null };
  }
  return [
    action('row', t('format.above'), addRowBefore, top > 0),
    action('row', t('format.below'), addRowAfter),
    action('column', t('format.left'), addColumnBefore),
    action('column', t('format.right'), addColumnAfter),
    action('row', t('format.deleteRow'), deleteRow, top > 0 && bottom - top < map.height - 1),
    action('column', t('format.deleteColumn'), deleteColumn, right - left < map.width),
    action('exit', t('format.exit'), exitTable),
  ];
}
