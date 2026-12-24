import { closeHistory } from '@milkdown/kit/prose/history';
import { TextSelection, EditorState, type Transaction } from '@milkdown/kit/prose/state';
import { moveTableColumn, moveTableRow, selectedRect } from '@milkdown/kit/prose/tables';
import type { EditorView } from '@milkdown/kit/prose/view';
import type { Translator } from './locale.ts';
import { tableTools } from './editor-table.ts';

export type Axis = 'block' | 'row' | 'column';

export function blockPosition(view: EditorView, element: HTMLElement) {
  const parent = element.parentElement;
  if (parent !== view.dom) return null;
  const pos = view.posAtDOM(parent, Array.prototype.indexOf.call(parent.children, element));
  const node = view.state.doc.nodeAt(pos);
  return node && view.nodeDOM(pos) === element ? { pos, node } : null;
}

export function cellState(view: EditorView, cell: HTMLElement) {
  const state = view.state;
  const $cell = state.doc.resolve(view.posAtDOM(cell, 0));
  return EditorState.create({ doc: state.doc, selection: TextSelection.near($cell) });
}

export function moveBlock(state: EditorState, from: number, to: number) {
  const node = state.doc.nodeAt(from);
  const target = state.doc.nodeAt(to);
  if (!node || !target || from === to) return;
  const dest = to > from ? to + target.nodeSize - node.nodeSize : to;
  const tr = state.tr.delete(from, from + node.nodeSize).insert(dest, node);
  return tr.setSelection(TextSelection.near(tr.doc.resolve(dest + 1)));
}

export function moveCell(
  state: EditorState,
  axis: 'row' | 'column',
  to: number,
  dispatch: (tr: Transaction) => void,
) {
  const { top, left, map } = selectedRect(state);
  const row = axis === 'row';
  const from = row ? top : left;
  if (from === to || to < 0 || to >= (row ? map.height : map.width) || (row && (!from || !to)))
    return;
  const move = row ? moveTableRow : moveTableColumn;
  move({ from, to })(state, dispatch);
}

export function axisActions(view: EditorView, element: HTMLElement, axis: Axis, t: Translator) {
  const dispatch = (tr: Transaction) =>
    view.dispatch(closeHistory(tr).setMeta('cospace-command', true).scrollIntoView());
  const row = axis === 'row';
  const directions =
    axis === 'column'
      ? [t('format.moveLeft'), t('format.moveRight')]
      : [t('format.up'), t('format.down')];
  if (axis === 'block') {
    const block = blockPosition(view, element);
    if (!block) return [];
    const { pos, node } = block;
    const before = view.state.doc.resolve(pos).nodeBefore;
    return directions.map((label, i) => {
      const target = i ? pos + node.nodeSize : pos - (before?.nodeSize ?? 0);
      return {
        label,
        disabled: target === pos || target >= view.state.doc.content.size,
        run: () => {
          const tr = moveBlock(view.state, pos, target);
          if (tr) dispatch(tr);
        },
      };
    });
  }
  const state = cellState(view, element);
  const { top, left, map, tableStart, table } = selectedRect(state);
  const index = row ? top : left;
  const items = tableTools(state, t)
    .filter((item) => item.axis === axis)
    .map(({ label, cmd }) => ({
      label,
      disabled: !cmd(state),
      run: () => {
        cmd(state, dispatch);
      },
    }));
  const moves = directions.map((label, i) => {
    const to = index + (i ? 1 : -1);
    return {
      label,
      disabled: row ? top === 0 || to < 1 || to >= map.height : to < 0 || to >= map.width,
      run: () => moveCell(state, axis, to, dispatch),
    };
  });
  const align = row
    ? []
    : [t('format.alignLeft'), t('format.alignCenter'), t('format.alignRight')].map((label, i) => {
        const alignment = ['left', 'center', 'right'][i]!;
        return {
          label,
          disabled: false,
          run: () => {
            const tr = state.tr;
            for (let r = 0; r < map.height; r++) {
              const offset = map.map[r * map.width + left]!;
              const cell = table.nodeAt(offset)!;
              if (cell.attrs.alignment !== alignment)
                tr.setNodeMarkup(tableStart + offset, undefined, { ...cell.attrs, alignment });
            }
            if (tr.docChanged) dispatch(tr);
          },
        };
      });
  return [...items.slice(0, 2), ...moves, ...align, ...items.slice(2)];
}
