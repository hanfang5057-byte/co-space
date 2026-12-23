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
import { TextSelection, type Command, type EditorState } from '@milkdown/kit/prose/state';
import { closeHistory } from '@milkdown/kit/prose/history';

export const exitTable: Command = (state, dispatch) => {
  if (!isInTable(state)) return false;
  if (dispatch) {
    const { tableStart, table } = selectedRect(state);
    const pos = tableStart + table.nodeSize - 1;
    const tr = state.tr;
    if (!state.doc.nodeAt(pos)?.isTextblock) tr.insert(pos, state.schema.nodes.paragraph!.create());
    dispatch(tr.setSelection(TextSelection.create(tr.doc, pos + 1)).scrollIntoView());
  }
  return true;
};
export function tableTools(state: EditorState, t: (key: string) => string) {
  if (!isInTable(state)) return [];
  const { top, bottom, left, right, map } = selectedRect(state);
  function action(label: string, command: Command, enabled = true) {
    const cmd: Command = (s, dispatch) =>
      enabled && command(s, dispatch ? (tr) => dispatch(closeHistory(tr)) : undefined);
    return { label, cmd, Icon: null };
  }
  return [
    action(t('format.above'), addRowBefore, top > 0),
    action(t('format.below'), addRowAfter),
    action(t('format.left'), addColumnBefore),
    action(t('format.right'), addColumnAfter),
    action(t('format.deleteRow'), deleteRow, top > 0 && bottom - top < map.height - 1),
    action(t('format.deleteColumn'), deleteColumn, right - left < map.width),
    action(t('format.exit'), exitTable),
  ];
}
