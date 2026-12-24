import {
  List,
  ListOrdered,
  ListChecks,
  Table,
  Quote,
  SquareCode,
  Minus,
  Pilcrow,
  Heading1,
  Heading2,
  Heading3,
  Heading4,
  Heading5,
  Heading6,
} from 'lucide-react';
import { closeHistory } from '@milkdown/kit/prose/history';
import { setBlockType, wrapIn } from '@milkdown/kit/prose/commands';
import { wrapInList } from '@milkdown/kit/prose/schema-list';
import { EditorState, TextSelection, type Command } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import type { Ctx } from '@milkdown/kit/ctx';
import { commandsCtx } from '@milkdown/core';
import { createTable } from '@milkdown/kit/preset/gfm';
import { addBlockTypeCommand } from '@milkdown/kit/preset/commonmark';
import type { Translator } from './locale.ts';

export function blockControls(view: EditorView, ctx: Ctx, t: Translator) {
  const { nodes } = view.state.schema;
  const block = (level: number) =>
    setBlockType(level ? nodes.heading! : nodes.paragraph!, level ? { level } : undefined);
  const insert =
    (table: boolean): Command =>
    (s, dispatch) => {
      if (s.selection.$from.parent.type.spec.code) return false;
      if (dispatch)
        ctx
          .get(commandsCtx)
          .call(addBlockTypeCommand.key, { nodeType: table ? createTable(ctx, 3, 3) : nodes.hr! });
      return true;
    };
  const task: Command = (s, dispatch) =>
    wrapInList(nodes.bullet_list!)(
      s,
      dispatch
        ? (tr) => {
            const pos = tr.selection.$from;
            for (let i = pos.depth; i > 0; i--)
              if (pos.node(i).type === nodes.list_item) {
                const depth = i - 1;
                pos.node(depth).forEach((item, offset) =>
                  tr.setNodeMarkup(pos.start(depth) + offset, undefined, {
                    ...item.attrs,
                    checked: false,
                  }),
                );
                break;
              }
            dispatch(tr);
          }
        : undefined,
    );
  const actions = [
    { Icon: List, label: t('format.list'), cmd: wrapInList(nodes.bullet_list!) },
    { Icon: ListOrdered, label: t('format.ordered'), cmd: wrapInList(nodes.ordered_list!) },
    { Icon: ListChecks, label: t('format.task'), cmd: task },
    {
      Icon: Table,
      create: () => createTable(ctx, 3, 3),
      label: t('format.table'),
      cmd: insert(true),
    },
    { Icon: Quote, label: t('format.quote'), cmd: wrapIn(nodes.blockquote!) },
    { Icon: SquareCode, label: t('format.code'), cmd: setBlockType(nodes.code_block!) },
    { Icon: Minus, create: () => nodes.hr!.create(), label: t('format.rule'), cmd: insert(false) },
  ];
  const levels = Array.from({ length: 7 }, (_, level) => ({
    Icon: null,
    label: level ? t('format.heading', { level }) : t('format.body'),
    cmd: block(level),
  }));
  return { actions, levels };
}
// Prepare the paragraph without dispatching it. The toolbar command and the
// trigger replacement must be one undoable edit, including for list wrappers.
export function insertChoices(view: EditorView, ctx: Ctx, t: Translator, from: number, to: number) {
  const state = view.state;
  const { actions, levels } = blockControls(view, ctx, t);
  const icons = [Pilcrow, Heading1, Heading2, Heading3, Heading4, Heading5, Heading6];
  return [
    ...levels.map((item, i) => ({ ...item, create: undefined, Icon: icons[i]! })),
    ...actions,
  ].map((item) => ({
    Icon: item.Icon,
    label: item.label,
    disabled: false,
    run: () => {
      const direct = item.create;
      const node = direct ? direct() : state.schema.nodes.paragraph!.create();
      const tr = closeHistory(state.tr.replaceWith(from, to, node)).setMeta(
        'cospace-command',
        true,
      );
      tr.setSelection(TextSelection.near(tr.doc.resolve(from + 1)));
      if (!direct) {
        item.cmd(EditorState.create({ doc: tr.doc, selection: tr.selection }), (change) => {
          for (const step of change.steps) tr.step(step);
          tr.setSelection(TextSelection.near(tr.doc.resolve(change.selection.from)));
        });
      }
      view.dispatch(tr.scrollIntoView());
    },
  }));
}
