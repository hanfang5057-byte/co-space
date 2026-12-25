import { useId, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom';
import { GripHorizontal, GripVertical, Plus } from 'lucide-react';
import { closeHistory, isHistoryTransaction } from '@milkdown/kit/prose/history';
import { ReplaceAroundStep, ReplaceStep } from '@milkdown/kit/prose/transform';
import type { Transaction } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import type { EditorToolbar } from './EditorToolbar.tsx';
import type { EditorUpdate } from './editor-input.ts';
import { insertChoices } from './editor-blocks.ts';
import {
  axisActions,
  blockPosition,
  cellState,
  moveBlock,
  moveCell,
  type Axis,
} from './editor-float-actions.ts';

interface Target {
  element: HTMLElement;
  doc: EditorView['state']['doc'];
}
type Menu = Target & { kind: Axis | 'insert' | 'slash'; query: string };
interface SlashSession {
  pos: number;
  query: string;
  suspended: boolean;
}
interface Choice {
  label: string;
  disabled: boolean;
  run: () => void;
  Icon?: typeof Plus | null;
}
function blockAt(view: EditorView, node: Element) {
  let block = node;
  while (block.parentElement && block.parentElement !== view.dom) block = block.parentElement;
  return block.parentElement === view.dom && block instanceof HTMLElement ? block : null;
}

function bounds(element: HTMLElement) {
  const wrap = element.closest('.space-paper-wrap');
  const area = wrap?.getBoundingClientRect();
  const toolbar = wrap?.querySelector('.space-editor-toolbar-host')?.getBoundingClientRect();
  return {
    left: Math.max(0, area?.left ?? 0),
    right: Math.min(innerWidth, area?.right ?? innerWidth),
    top: Math.max(0, area?.top ?? 0, toolbar?.bottom ?? 0),
    bottom: Math.min(innerHeight, area?.bottom ?? innerHeight),
  };
}

function firstLineCenter(element: HTMLElement) {
  const range = document.createRange();
  range.selectNodeContents(element);
  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const rect of Array.from(range.getClientRects())) {
    if (rect.height <= 0 || rect.top >= top) continue;
    top = rect.top;
    bottom = rect.bottom;
  }
  return Number.isFinite(top) ? (top + bottom) / 2 : null;
}

function positionHandles(root: HTMLElement, element: HTMLElement, cell: boolean) {
  const rect = element.getBoundingClientRect();
  const table = element.closest('table')?.parentElement?.getBoundingClientRect();
  const { left, right, top, bottom } = bounds(element);
  const anchor = table ?? rect;
  const width = cell ? 26 : 52;
  const x = anchor.left - width - 4;
  // When the gutter has scrolled offscreen, use the trailing visible edge.
  root.style.left = (x >= left ? x : right - width - 4) + 'px';
  // Center the block handles on the actual first line (lists, quotes and code
  // can inset it), in the same viewport coordinates the fixed bar uses.
  const firstLine = firstLineCenter(element);
  const y = cell ? rect.top + rect.height / 2 - 13 : (firstLine ?? rect.top + rect.height / 2) - 13;
  root.style.top = Math.max(top, Math.min(bottom - 26, y)) + 'px';
  root.style.visibility =
    rect.bottom <= top || rect.top >= bottom || rect.right <= left || rect.left >= right
      ? 'hidden'
      : 'visible';
  root.style.setProperty(
    '--column-x',
    Math.max(left, Math.min(right - 26, rect.left + rect.width / 2 - 13)) + 'px',
  );
  root.style.setProperty('--column-y', Math.max(top, anchor.top - 26) + 'px');
}

function dragTarget(view: EditorView, source: HTMLElement, axis: Axis, e: PointerEvent) {
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  if (!hit || !view.dom.contains(hit)) return;
  if (axis === 'block') return blockAt(view, hit);
  const cell = hit.closest('td,th');
  if (!(cell instanceof HTMLTableCellElement) || cell.closest('table') !== source.closest('table'))
    return;
  return axis === 'row' ? cell.parentElement : cell;
}

function transactionMeta(transaction: Transaction, key: string) {
  let current: Transaction | null = transaction;
  while (current) {
    const value = current.getMeta(key);
    if (value !== undefined && value !== null) return value;
    current = current.getMeta('appendedTransaction') as Transaction | null;
  }
  return undefined;
}

function historyTransaction(transaction: Transaction) {
  let current: Transaction | null = transaction;
  while (current) {
    if (isHistoryTransaction(current)) return true;
    current = current.getMeta('appendedTransaction') as Transaction | null;
  }
  return false;
}

// Slash commands react only to explicit typing. Paste, history replay, remote
// document sync and editor commands are distinct transaction sources.
function inputSource(transaction: Transaction | null, composing: boolean) {
  if (!transaction) return 'none';
  const event = transactionMeta(transaction, 'uiEvent');
  if (transactionMeta(transaction, 'paste') || event === 'paste') return 'paste';
  if (transactionMeta(transaction, 'cospace-command')) return 'command';
  if (historyTransaction(transaction)) return 'history';
  if (transactionMeta(transaction, 'addToHistory') === false) return 'remote';
  if (transactionMeta(transaction, 'composition') != null || composing) return 'composition';
  if (transactionMeta(transaction, 'pointer')) return 'pointer';
  if (event) return 'ui';
  return 'typing';
}

function insertedSlash(transaction: Transaction) {
  let current: Transaction | null = transaction;
  while (current) {
    for (const step of current.steps) {
      if (step instanceof ReplaceStep || step instanceof ReplaceAroundStep) {
        const inserted = step.slice.content.textBetween(0, step.slice.content.size, '\n', '\n');
        if (inserted.replace(/^\n+/, '').startsWith('/')) return true;
      }
    }
    current = current.getMeta('appendedTransaction') as Transaction | null;
  }
  return false;
}

function readSlash(view: EditorView) {
  const { selection } = view.state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if ($from.depth !== 1 || $from.parent.type.name !== 'paragraph') return null;
  if ($from.parentOffset !== $from.parent.content.size || $from.parentOffset > 41) return null;
  const text = $from.parent.textContent;
  if (!/^\/[^\s/]{0,40}$/.test(text) || text.length !== $from.parentOffset) return null;
  return { pos: $from.before(), query: text.slice(1).toLowerCase() };
}

function selectionBlock(view: EditorView) {
  const { $from } = view.state.selection;
  if ($from.depth > 1) {
    const cell = view.dom.querySelector<HTMLElement>('.space-current-cell');
    if (cell) return cell;
  }
  if ($from.depth < 1) return null;
  const pos = $from.before(1);
  const node = view.state.doc.nodeAt(pos);
  if (!node || !node.isBlock) return null;
  const element = view.nodeDOM(pos);
  return element instanceof HTMLElement && blockPosition(view, element) ? element : null;
}

export function EditorFloats({ view, subscribe, ctx, t }: ComponentProps<typeof EditorToolbar>) {
  const [target, setTarget] = useState<Target | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [cursor, setCursor] = useState(0);
  const root = useRef<HTMLDivElement>(null),
    handles = useRef<HTMLDivElement>(null),
    popup = useRef<HTMLDivElement>(null);
  const targetRef = useRef<Target | null>(null);
  const menuRef = useRef<Menu | null>(null);
  const cursorRef = useRef(0);
  const slashRef = useRef<SlashSession | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const returnFocus = useRef<string | null>(null);
  const suppressClick = useRef(false);
  const drag = useRef<AbortController | null>(null);
  const propsRef = useRef({ ctx, t });
  propsRef.current = { ctx, t };
  const id = useId();
  const slash = menu?.kind === 'slash';
  const cell = !!target?.element.matches('td,th');

  function applyTarget(next: Target | null) {
    const previous = targetRef.current;
    if (
      previous === next ||
      (previous && next && previous.element === next.element && previous.doc === next.doc)
    )
      return;
    targetRef.current = next;
    setTarget(next);
  }
  function applyMenu(next: Menu | null) {
    if (menuRef.current === next) return;
    menuRef.current = next;
    setMenu(next);
  }
  function applyCursor(next: number) {
    cursorRef.current = next;
    setCursor(next);
  }
  function clearSlash() {
    slashRef.current = null;
    if (menuRef.current?.kind === 'slash') applyMenu(null);
  }
  function cancelMenus(clearTarget: boolean) {
    returnFocus.current = null;
    clearSlash();
    if (menuRef.current) applyMenu(null);
    if (clearTarget) applyTarget(null);
  }
  function open(next: Menu | null) {
    applyCursor(0);
    if (next?.kind !== 'slash') slashRef.current = null;
    applyMenu(next);
  }
  function showSlash(session: SlashSession) {
    const node = view.state.doc.nodeAt(session.pos);
    const element = node ? view.nodeDOM(session.pos) : null;
    if (!(element instanceof HTMLElement)) {
      clearSlash();
      return;
    }
    const current = menuRef.current;
    if (
      current?.kind === 'slash' &&
      current.doc === view.state.doc &&
      current.query === session.query &&
      current.element === element
    )
      return;
    if (current?.kind !== 'slash' || current.query !== session.query) applyCursor(0);
    applyMenu({
      element,
      doc: view.state.doc,
      kind: 'slash',
      query: session.query,
    });
  }
  function choices(): Choice[] {
    const current = menuRef.current;
    if (
      view.isDestroyed ||
      !current ||
      current.doc !== view.state.doc ||
      !view.dom.contains(current.element)
    )
      return [];
    const { kind, element, query } = current;
    if (kind !== 'insert' && kind !== 'slash')
      return axisActions(view, element, kind, propsRef.current.t);
    const block = blockPosition(view, element);
    if (!block) return [];
    const end = block.pos + block.node.nodeSize;
    return insertChoices(
      view,
      propsRef.current.ctx,
      propsRef.current.t,
      kind === 'slash' ? block.pos : end,
      end,
    ).filter((item) => item.label.toLowerCase().includes(query));
  }
  function runItem(item: Choice | undefined) {
    const current = menuRef.current;
    if (
      !item ||
      item.disabled ||
      view.isDestroyed ||
      view.composing ||
      !view.editable ||
      !current ||
      current.doc !== view.state.doc
    )
      return;
    cancelMenus(true);
    view.focus();
    item.run();
  }
  function syncTarget(update?: EditorUpdate) {
    if (view.isDestroyed) {
      applyTarget(null);
      return;
    }
    const element = view.hasFocus() ? selectionBlock(view) : null;
    if (element) {
      applyTarget({ element, doc: view.state.doc });
      return;
    }
    const changed = !!update?.previous && update.previous.doc !== view.state.doc;
    const selectionSet = !!update?.transaction?.selectionSet;
    if (changed || selectionSet || targetRef.current) applyTarget(null);
  }
  function syncSlash(update?: EditorUpdate) {
    const transaction = update?.transaction ?? null;
    const session = slashRef.current;
    if (view.isDestroyed) {
      clearSlash();
      return;
    }
    if (session) {
      if (view.composing) {
        session.suspended = true;
        if (menuRef.current?.kind === 'slash') applyMenu(null);
        return;
      }
      if (transaction?.docChanged) {
        const source = inputSource(transaction, false);
        if (source !== 'typing' && source !== 'composition') {
          clearSlash();
          return;
        }
      }
      const current = readSlash(view);
      if (!current || current.pos !== session.pos) {
        clearSlash();
        return;
      }
      session.suspended = false;
      session.query = current.query;
      showSlash(session);
      return;
    }
    if (view.composing || !transaction || !transaction.docChanged) return;
    if (inputSource(transaction, false) !== 'typing') return;
    if (!view.hasFocus() || !insertedSlash(transaction)) return;
    const current = readSlash(view);
    if (!current) return;
    const next: SlashSession = { pos: current.pos, query: current.query, suspended: false };
    slashRef.current = next;
    showSlash(next);
  }
  function resumeSlash() {
    const session = slashRef.current;
    if (!session || view.composing) return;
    const current = readSlash(view);
    if (!current || current.pos !== session.pos) {
      clearSlash();
      return;
    }
    session.suspended = false;
    session.query = current.query;
    showSlash(session);
  }
  const items = choices();
  const enabled = items.filter((item) => !item.disabled);
  const active = enabled[cursor] ?? enabled[0];
  const visible = !!active;

  useLayoutEffect(() => {
    const dom = view.dom;
    slashRef.current = null;
    applyMenu(null);
    applyTarget(null);
    const sync = (update?: EditorUpdate) => {
      if (view.isDestroyed) {
        cancelMenus(true);
        return;
      }
      if (menuRef.current && menuRef.current.kind !== 'slash') open(null);
      syncTarget(update);
      syncSlash(update);
    };
    const hover = (e: PointerEvent) => {
      if (
        drag.current ||
        menuRef.current ||
        view.composing ||
        !(e.target instanceof HTMLElement) ||
        e.buttons
      )
        return;
      const element = e.target.closest<HTMLElement>('td,th') ?? blockAt(view, e.target);
      if (
        element &&
        element !== targetRef.current?.element &&
        (element.matches('td,th') || blockPosition(view, element))
      )
        applyTarget({ element, doc: view.state.doc });
    };
    const leave = (e: PointerEvent) => {
      if (menuRef.current || drag.current) return;
      if (dom.contains(e.target as Node) || root.current?.contains(e.target as Node)) return;
      if (view.hasFocus()) syncTarget();
      else applyTarget(null);
    };
    const dismiss = (e: Event) => {
      const target = e.target as Node;
      if (root.current?.contains(target) || view.dom.contains(target)) return;
      cancelMenus(true);
    };
    const focus = () => {
      syncTarget();
    };
    const compositionStart = () => {
      const session = slashRef.current;
      if (session) {
        session.suspended = true;
        if (menuRef.current?.kind === 'slash') applyMenu(null);
      } else if (menuRef.current) open(null);
      applyTarget(null);
    };
    const compositionEnd = () => {
      if (!slashRef.current) return;
      resumeSlash();
    };
    const slashKey = (e: KeyboardEvent) => {
      const current = menuRef.current;
      if (!slashRef.current || current?.kind !== 'slash') return;
      if (e.isComposing || view.composing) {
        e.stopPropagation();
        return;
      }
      if (e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey) return;
      if (e.key === 'Escape') {
        clearSlash();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.key === 'Tab') {
        clearSlash();
        return;
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const enabled = choices().filter((item) => !item.disabled);
        if (!enabled.length) return;
        const active = enabled[cursorRef.current] ?? enabled[0]!;
        const index = enabled.indexOf(active);
        const step = e.key === 'ArrowDown' ? 1 : -1;
        applyCursor((index + step + enabled.length) % enabled.length);
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        const enabled = choices().filter((item) => !item.disabled);
        const active = enabled[cursorRef.current] ?? enabled[0];
        if (!active) return;
        runItem(active);
        e.preventDefault();
        e.stopPropagation();
      }
    };
    const stop = subscribe(sync);
    dom.addEventListener('keydown', slashKey, true);
    dom.addEventListener('focus', focus);
    dom.addEventListener('pointermove', hover);
    dom.addEventListener('compositionstart', compositionStart, true);
    dom.addEventListener('compositionend', compositionEnd);
    document.addEventListener('pointermove', leave);
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss, true);
    sync();
    return () => {
      stop();
      dom.removeEventListener('keydown', slashKey, true);
      dom.removeEventListener('focus', focus);
      dom.removeEventListener('pointermove', hover);
      dom.removeEventListener('compositionstart', compositionStart, true);
      dom.removeEventListener('compositionend', compositionEnd);
      document.removeEventListener('pointermove', leave);
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss, true);
    };
  }, [view, subscribe]);
  useLayoutEffect(() => () => drag.current?.abort(), []);
  useLayoutEffect(() => {
    if (!target || !handles.current || menu) return;
    const bar = handles.current;
    return autoUpdate(target.element, bar, () => positionHandles(bar, target.element, cell));
  }, [cell, target, menu]);
  useLayoutEffect(() => {
    const list = popup.current;
    if (!menu || !list) return;
    let live = true;
    const boundary = view.dom.closest('.space-paper-wrap') ?? view.dom;
    const anchor = {
      contextElement: menu.element,
      getBoundingClientRect() {
        const r = menu.element.getBoundingClientRect();
        if (slash) return r;
        // A tall paragraph can span more than a viewport. Anchor to its
        // visible handle line instead of placing below the whole block.
        const { top, bottom } = bounds(menu.element);
        const y = menu.kind === 'row' ? r.top + r.height / 2 - 13 : r.top;
        return new DOMRect(r.left, Math.max(top, Math.min(bottom - 26, y)), r.width, 26);
      },
    };
    let placed = false;
    const stop = autoUpdate(anchor, list, () => {
      const boundsTop = bounds(menu.element).top;
      const padding = {
        left: 6,
        right: 6,
        bottom: 6,
        top: Math.max(6, boundsTop - boundary.getBoundingClientRect().top + 6),
      };
      void computePosition(anchor, list, {
        strategy: 'fixed',
        placement: 'bottom-start',
        middleware: [
          offset(5),
          flip({ boundary, padding }),
          shift({ boundary, padding }),
          size({
            boundary,
            padding,
            apply({ availableHeight, availableWidth }) {
              list.style.maxHeight = Math.max(0, Math.min(320, availableHeight)) + 'px';
              list.style.maxWidth = Math.max(0, availableWidth) + 'px';
            },
          }),
        ],
      }).then(({ x, y }) => {
        if (live) {
          Object.assign(list.style, { top: y + 'px', left: x + 'px', visibility: 'visible' });
          if (!placed && !slash && !list.contains(document.activeElement))
            list
              .querySelector<HTMLButtonElement>('[aria-selected=true]')
              ?.focus({ preventScroll: true });
          placed = true;
        }
      });
    });
    return () => {
      live = false;
      stop();
    };
  }, [menu, view, visible]);
  useLayoutEffect(() => {
    const list = popup.current;
    if (!list || !visible) return;
    const button = list.querySelector<HTMLButtonElement>('[aria-selected=true]');
    if (button) {
      if (!slash) button.focus({ preventScroll: true });
      if (button.offsetTop < list.scrollTop) list.scrollTop = button.offsetTop;
      else if (button.offsetTop + button.offsetHeight > list.scrollTop + list.clientHeight)
        list.scrollTop = button.offsetTop + button.offsetHeight - list.clientHeight;
    }
    if (slash) {
      view.dom.setAttribute('aria-controls', id);
      if (button) view.dom.setAttribute('aria-activedescendant', button.id);
      return () => {
        view.dom.removeAttribute('aria-controls');
        view.dom.removeAttribute('aria-activedescendant');
      };
    }
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || view.composing) {
        e.stopPropagation();
        return;
      }
      if (e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey) return;
      if (e.key === 'Escape' || e.key === 'Tab') {
        const opener = openerRef.current;
        if (e.key === 'Escape') returnFocus.current = opener?.dataset.axis ?? '';
        open(null);
        if (e.key === 'Escape' && opener?.isConnected) {
          opener.focus({ preventScroll: true });
          returnFocus.current = null;
        } else if (!view.isDestroyed) view.focus();
        if (e.key === 'Tab') return;
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const options = choices().filter((item) => !item.disabled);
        if (!options.length) return;
        const current = options[cursorRef.current] ?? options[0]!;
        const index = options.indexOf(current);
        const step = e.key === 'ArrowDown' ? 1 : -1;
        applyCursor((index + step + options.length) % options.length);
      } else if (e.key === 'Enter' && !e.shiftKey) {
        const options = choices().filter((item) => !item.disabled);
        runItem(options[cursorRef.current] ?? options[0]);
      } else return;
      e.preventDefault();
      e.stopPropagation();
    };
    list.addEventListener('keydown', key, true);
    return () => {
      list.removeEventListener('keydown', key, true);
    };
  });
  useLayoutEffect(() => {
    const axis = returnFocus.current;
    if (menu || axis === null) return;
    returnFocus.current = null;
    const next = axis
      ? root.current?.querySelector<HTMLButtonElement>(`.space-block-tools [data-axis="${axis}"]`)
      : null;
    if (next?.isConnected) next.focus({ preventScroll: true });
    else if (!view.isDestroyed) view.focus();
  });
  function start(e: React.PointerEvent, axis: Axis) {
    const current = targetRef.current;
    if (!current || e.button !== 0 || view.composing || !view.editable) return;
    if (drag.current || (!e.isPrimary && e.pointerType)) return;
    suppressClick.current = false;
    const source = current.element;
    const controller = new AbortController();
    drag.current = controller;
    const { signal } = controller;
    let moved = false;
    const marker = root.current!.querySelector<HTMLElement>('.space-drop-marker')!;
    const cancel = () => {
      controller.abort();
      marker.hidden = true;
      drag.current = null;
    };
    window.addEventListener(
      'pointermove',
      (event) => {
        if (event.pointerId !== e.pointerId) return;
        if (!moved && Math.hypot(event.clientX - e.clientX, event.clientY - e.clientY) < 5) return;
        moved = true;
        const dest = dragTarget(view, source, axis, event);
        marker.hidden = !dest;
        if (!dest) return;
        const r = dest.getBoundingClientRect(),
          s = source.getBoundingClientRect();
        const col = axis === 'column';
        Object.assign(marker.style, {
          left: (col && r.left > s.left ? r.right : r.left) + 'px',
          top: (!col && r.top > s.top ? r.bottom : r.top) + 'px',
          width: (col ? 2 : r.width) + 'px',
          height: (col ? r.height : 2) + 'px',
        });
      },
      { signal },
    );
    window.addEventListener(
      'pointerup',
      (event) => {
        if (event.pointerId !== e.pointerId) return;
        cancel();
        if (!moved) return;
        suppressClick.current = true;
        setTimeout(() => {
          suppressClick.current = false;
        }, 0);
        applyTarget(null);
        if (
          view.isDestroyed ||
          view.state.doc !== current.doc ||
          view.composing ||
          !view.editable ||
          !view.dom.contains(source)
        )
          return;
        const dest = dragTarget(view, source, axis, event);
        if (!dest) return;
        view.focus();
        if (axis === 'block') {
          const a = blockPosition(view, source),
            b = blockPosition(view, dest);
          const tr = a && b && moveBlock(view.state, a.pos, b.pos);
          if (tr) view.dispatch(closeHistory(tr).setMeta('cospace-command', true));
        } else {
          const to =
            dest instanceof HTMLTableRowElement
              ? dest.rowIndex
              : (dest as HTMLTableCellElement).cellIndex;
          moveCell(cellState(view, source), axis, to, (tr) =>
            view.dispatch(closeHistory(tr).setMeta('cospace-command', true)),
          );
        }
      },
      { signal },
    );
    window.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape') cancel();
      },
      { signal },
    );
    window.addEventListener('pointercancel', cancel, { signal });
    window.addEventListener('blur', cancel, { signal });
  }
  function handle(kind: Axis | 'insert', label: string, Icon: typeof Plus) {
    return (
      <button
        type="button"
        data-axis={kind}
        disabled={kind === 'block' && view.state.doc.childCount < 2}
        aria-haspopup="listbox"
        aria-label={label}
        title={label}
        onPointerDown={(e) => {
          if (kind !== 'insert') start(e, kind);
        }}
        onClick={(e) => {
          if (suppressClick.current) {
            suppressClick.current = false;
            return;
          }
          const current = targetRef.current;
          if (
            current &&
            !view.composing &&
            current.doc === view.state.doc &&
            view.dom.contains(current.element)
          ) {
            openerRef.current = e.currentTarget;
            open({ ...current, kind, query: '' });
          }
        }}
      >
        <Icon size={16} />
      </button>
    );
  }
  return (
    <div className="space-editor-floats" ref={root} onMouseDown={(e) => e.preventDefault()}>
      <div className="space-drop-marker" hidden />
      {target && !menu && (
        <div className="space-block-tools" ref={handles}>
          {cell ? (
            <>
              {handle('row', t('format.rowMenu'), GripVertical)}
              {handle('column', t('format.columnMenu'), GripHorizontal)}
            </>
          ) : (
            <>
              {handle('insert', t('format.insertBlock'), Plus)}
              {handle('block', t('format.moveBlock'), GripVertical)}
            </>
          )}
        </div>
      )}
      {visible && (
        <div
          className="space-insert-menu"
          ref={popup}
          id={id}
          role="listbox"
          aria-label={
            menu?.kind === 'row'
              ? t('format.rowMenu')
              : menu?.kind === 'column'
                ? t('format.columnMenu')
                : menu?.kind === 'block'
                  ? t('format.moveBlock')
                  : t('format.insert')
          }
        >
          {items.map((item, i) => (
            <button
              type="button"
              key={item.label}
              id={id + '-' + i}
              role="option"
              aria-label={item.label}
              aria-selected={active === item}
              tabIndex={-1}
              disabled={item.disabled}
              onClick={() => runItem(item)}
            >
              {item.Icon && <item.Icon size={16} />}
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
