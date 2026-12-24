import { useLayoutEffect, useRef, useState } from 'react';
import {
  Undo2,
  Redo2,
  Bold,
  Italic,
  Strikethrough,
  Code,
  Link,
  List,
  ListOrdered,
  ListChecks,
  Table,
  Quote,
  SquareCode,
  Minus,
  Ellipsis,
  ChevronDown,
} from 'lucide-react';
import { undo, redo } from '@milkdown/kit/prose/history';
import { setBlockType, toggleMark, wrapIn } from '@milkdown/kit/prose/commands';
import { wrapInList } from '@milkdown/kit/prose/schema-list';
import type { Command } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import type { Ctx } from '@milkdown/kit/ctx';
import { commandsCtx } from '@milkdown/core';
import { tableTools } from './editor-table.ts';
import { createTable } from '@milkdown/kit/preset/gfm';
import { addBlockTypeCommand } from '@milkdown/kit/preset/commonmark';

type Translate = (key: string, vars?: Record<string, number | string>) => string;
function blockLabel(view: EditorView, t: Translate) {
  const {
    doc,
    selection: { from, to, $from },
  } = view.state;
  const parent = $from.parent;
  let mixed = false;
  if (from !== to)
    doc.nodesBetween(from, to, (node) => {
      if (
        node.isTextblock &&
        (node.type !== parent.type || node.attrs.level !== parent.attrs.level)
      )
        mixed = true;
      return !mixed && !node.isTextblock;
    });
  if (mixed) return t('format.mixed');
  if (parent.type.name === 'code_block') return t('format.code');
  return parent.attrs.level
    ? t('format.heading', { level: Number(parent.attrs.level) })
    : t('format.body');
}

function controls(view: EditorView, ctx: Ctx, t: Translate, openLink: () => void) {
  const { state } = view;
  const {
    schema: { nodes, marks },
    selection: { from, to, $from, empty },
  } = state;
  function mark(name: string) {
    const type = marks[name]!;
    let yes = false,
      no = false;
    if (empty) yes = !!type.isInSet(state.storedMarks ?? $from.marks());
    else
      state.doc.nodesBetween(from, to, (node) => {
        if (node.isText) {
          if (type.isInSet(node.marks)) yes = true;
          else no = true;
        }
      });
    return {
      pressed: yes && no ? ('mixed' as const) : yes,
      cmd: toggleMark(type, undefined, { removeWhenPresent: false }),
    };
  }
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
  const link: Command = (s, dispatch) => {
    if (
      !s.selection.$from.sameParent(s.selection.$to) ||
      !s.selection.$from.parent.type.allowsMarkType(marks.link!)
    )
      return false;
    if (dispatch) openLink();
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
  return [
    { Icon: Undo2, label: t('format.undo'), cmd: undo },
    { Icon: Redo2, label: t('format.redo'), cmd: redo },
    { Icon: Bold, label: t('format.bold'), ...mark('strong') },
    { Icon: Italic, label: t('format.italic'), ...mark('emphasis') },
    { Icon: Strikethrough, label: t('format.strike'), ...mark('strike_through') },
    { Icon: Code, label: t('format.inline'), ...mark('inlineCode') },
    { Icon: Link, label: t('format.link'), ...mark('link'), cmd: link },
    { Icon: List, label: t('format.list'), cmd: wrapInList(nodes.bullet_list!) },
    { Icon: ListOrdered, label: t('format.ordered'), cmd: wrapInList(nodes.ordered_list!) },
    { Icon: ListChecks, label: t('format.task'), cmd: task },
    { Icon: Table, label: t('format.table'), cmd: insert(true) },
    { Icon: Quote, label: t('format.quote'), cmd: wrapIn(nodes.blockquote!) },
    { Icon: SquareCode, label: t('format.code'), cmd: setBlockType(nodes.code_block!) },
    { Icon: Minus, label: t('format.rule'), cmd: insert(false) },
    ...Array.from({ length: 7 }, (_, level) => ({
      Icon: null,
      label: level ? t('format.heading', { level }) : t('format.body'),
      cmd: block(level),
    })),
  ];
}

export function EditorToolbar({
  view,
  ctx,
  t,
  openLink,
  subscribe,
}: {
  view: EditorView;
  ctx: Ctx;
  t: Translate;
  openLink: () => void;
  subscribe: (fn: () => void) => () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const beforeResize = useRef<HTMLButtonElement | null>(null);
  const [menu, setMenu] = useState<'heading' | 'more' | 'table' | null>(null);
  const [width, setWidth] = useState(0);
  const [, refresh] = useState('');
  const items = controls(view, ctx, t, openLink);
  const tools = tableTools(view.state, t);
  const levels = items.slice(-7);
  // 12px padding, 98px style picker, then 32px per icon plus its 2px gap.
  const actions = items.slice(0, -levels.length);
  const slots = Math.floor((width - 110) / 34);
  const overflow = slots < actions.length;
  // A collapsed heading and More need 78px including padding and gap.
  const historySlots = Math.min(2, Math.floor((width - 78) / 34));
  const count = overflow ? Math.max(0, historySlots, slots - 1) : actions.length;
  function launcher(kind: typeof menu) {
    const bar = root.current!;
    return (
      bar.querySelector<HTMLButtonElement>(`:scope > [data-popup="${kind}"]`) ??
      bar.querySelector<HTMLButtonElement>(':scope > [data-popup="more"]')
    );
  }
  useLayoutEffect(() => {
    const previous = beforeResize.current;
    beforeResize.current = null;
    if (!overflow && menu === 'more') setMenu(null);
    // Inserting earlier commands or wrapping their labels can push a
    // retained menu item out of view. Scroll only the menu, never the paper.
    if (previous && previous === document.activeElement && previous.closest('.space-format-menu')) {
      const list = previous.parentElement!;
      const top = previous.offsetTop;
      const bottom = top + previous.offsetHeight;
      if (top < list.scrollTop) list.scrollTop = top;
      else if (bottom > list.scrollTop + list.clientHeight)
        list.scrollTop = bottom - list.clientHeight;
    }
    // Only repair focus lost by removing a toolbar button. A user may have
    // already returned to the editor while React scheduled the resize.
    if (
      !previous ||
      previous.isConnected ||
      document.activeElement !== document.body ||
      view.isDestroyed ||
      view.composing
    )
      return;
    const command = previous.dataset.command;
    const target = command
      ? root.current!.querySelector<HTMLButtonElement>(`[data-command="${command}"]:enabled`)
      : null;
    if (menu === 'more' && target?.parentElement === root.current) setMenu(null);
    const next = target ?? launcher('more');
    if (next) next.focus({ preventScroll: true });
    else view.focus();
  }, [width, overflow, menu, view]);
  const heading = blockLabel(view, t);
  useLayoutEffect(
    () =>
      subscribe(() => {
        const current = controls(view, ctx, t, openLink);
        refresh(
          JSON.stringify([
            blockLabel(view, t),
            tableTools(view.state, t).map((i) => i.cmd(view.state)),
            current.map((item) => [item.cmd(view.state), 'pressed' in item && item.pressed]),
          ]),
        );
      }),
    [subscribe, view, ctx, t, openLink],
  );
  useLayoutEffect(() => {
    const bar = root.current!;
    let lastWidth = 0;
    const observer = new ResizeObserver(() => {
      if (bar.clientWidth === lastWidth) return;
      lastWidth = bar.clientWidth;
      const active = document.activeElement;
      beforeResize.current =
        active instanceof HTMLButtonElement && bar.contains(active) ? active : null;
      setWidth(lastWidth);
    });
    observer.observe(bar);
    const close = (e: Event) => {
      if (!bar.contains(e.target as Node)) setMenu(null);
    };
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('focusin', close, true);
    return () => {
      observer.disconnect();
      document.removeEventListener('pointerdown', close, true);
      document.removeEventListener('focusin', close, true);
    };
  }, []);
  useLayoutEffect(() => {
    if (menu)
      root.current
        ?.querySelector<HTMLButtonElement>('.space-format-menu button:enabled')
        ?.focus({ preventScroll: true });
  }, [menu]);
  function button(item: (typeof items)[number], full = false) {
    const { Icon, label, cmd } = item;
    const command = items.indexOf(item);
    if (Icon === Table && tools.length)
      return (
        <button
          key={label}
          data-command={command >= 0 ? command : undefined}
          {...open('table')}
          aria-label={t('format.tools')}
          title={t('format.tools')}
        >
          <Table size={17} />
          {full && t('format.tools')}
        </button>
      );
    return (
      <button
        key={label}
        data-command={command >= 0 ? command : undefined}
        type="button"
        title={label}
        aria-label={label}
        aria-pressed={'pressed' in item ? item.pressed : undefined}
        disabled={!cmd(view.state)}
        onClick={() => {
          if (view.composing || view.isDestroyed) return;
          setMenu(null);
          view.focus();
          cmd(view.state, view.dispatch, view);
        }}
      >
        {Icon && <Icon size={17} aria-hidden />}
        {full && label}
      </button>
    );
  }
  function open(kind: NonNullable<typeof menu>) {
    return {
      type: 'button' as const,
      'aria-expanded': menu === kind,
      'data-popup': kind,
      onClick: () => {
        setMenu(menu === kind ? null : kind);
      },
    };
  }
  return (
    <div
      className="space-format-bar"
      ref={root}
      role="toolbar"
      aria-label={t('format.bar')}
      onMouseDown={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (menu) {
            setMenu(null);
            const button = launcher(menu);
            if (button) button.focus({ preventScroll: true });
            else view.focus();
          } else view.focus();
          return;
        }
        if (!['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) return;
        e.preventDefault();
        const buttons = Array.from(
          root.current!.querySelectorAll<HTMLButtonElement>(
            menu ? '.space-format-menu button:enabled' : ':scope > button:enabled',
          ),
        );
        const step = ['ArrowRight', 'ArrowDown'].includes(e.key) ? 1 : -1;
        buttons[
          (buttons.indexOf(e.target as HTMLButtonElement) + step + buttons.length) % buttons.length
        ]?.focus();
      }}
    >
      {actions.slice(0, Math.min(2, count)).map((i) => button(i))}
      <button className="space-format-heading" {...open('heading')}>
        <span>{heading}</span>
        <ChevronDown size={14} />
      </button>
      {actions.slice(2, count).map((i) => button(i))}
      {overflow && (
        <button {...open('more')} aria-label={t('toolbar.more')}>
          <Ellipsis size={17} />
        </button>
      )}
      {menu && (
        <div key={menu} className="space-format-menu" data-menu={menu}>
          {(menu === 'table' ? tools : menu === 'heading' ? levels : actions.slice(count)).map(
            (i) => button(i, true),
          )}
        </div>
      )}
    </div>
  );
}
