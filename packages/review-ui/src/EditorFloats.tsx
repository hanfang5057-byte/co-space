import { useId, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom';
import { GripHorizontal, GripVertical, Plus } from 'lucide-react';
import { closeHistory } from '@milkdown/kit/prose/history';
import type { EditorView } from '@milkdown/kit/prose/view';
import type { EditorToolbar } from './EditorToolbar.tsx';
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

function positionHandles(root: HTMLElement, element: HTMLElement, cell: boolean) {
  const rect = element.getBoundingClientRect();
  const table = element.closest('table')?.parentElement?.getBoundingClientRect();
  const { left, right, top, bottom } = bounds(element);
  const anchor = table ?? rect;
  const width = cell ? 26 : 52;
  const x = anchor.left - width - 4;
  // When the gutter has scrolled offscreen, use the trailing visible edge.
  root.style.left = (x >= left ? x : right - width - 4) + 'px';
  const y = rect.top + (cell ? rect.height / 2 - 13 : 0);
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

export function EditorFloats({ view, subscribe, ctx, t }: ComponentProps<typeof EditorToolbar>) {
  const [target, setTarget] = useState<Target | null>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [cursor, setCursor] = useState(0);
  const root = useRef<HTMLDivElement>(null),
    handles = useRef<HTMLDivElement>(null),
    popup = useRef<HTMLDivElement>(null);
  const composingSlash = useRef<HTMLElement | null>(null);
  const drag = useRef<AbortController | null>(null);
  const id = useId();
  const slash = menu?.kind === 'slash';
  const cell = !!target?.element.matches('td,th');
  function open(next: Menu | null) {
    setCursor(0);
    setMenu(next);
  }
  useLayoutEffect(() => {
    const dom = view.dom;
    let doc = view.state.doc;
    const hover = (e: PointerEvent) => {
      if (drag.current || menu || view.composing || !(e.target instanceof HTMLElement) || e.buttons)
        return;
      const element = e.target.closest<HTMLElement>('td,th') ?? blockAt(view, e.target);
      if (
        element &&
        element !== target?.element &&
        (element.matches('td,th') || blockPosition(view, element))
      )
        setTarget({ element, doc: view.state.doc });
    };
    const leave = (e: PointerEvent) => {
      if (
        !menu &&
        !drag.current &&
        !dom.contains(e.target as Node) &&
        !root.current?.contains(e.target as Node)
      )
        setTarget(null);
    };
    const dismiss = (e: Event) => {
      if (root.current?.contains(e.target as Node)) return;
      composingSlash.current =
        e.type === 'compositionstart' && menu?.kind === 'slash' ? menu.element : null;
      open(null);
      setTarget(null);
    };
    const update = (resume?: HTMLElement) => {
      const { selection, doc: current } = view.state;
      const previous = doc;
      const changed = doc !== current;
      doc = current;
      const { $from, empty } = selection;
      if (menu) open(null);
      if (view.composing) return;
      const element =
        $from.depth > 1 ? dom.querySelector<HTMLElement>('.space-current-cell') : null;
      if (element || changed || target) setTarget(element ? { element, doc } : null);
      if (
        (!changed && !resume) ||
        $from.parentOffset > 41 ||
        !empty ||
        $from.depth !== 1 ||
        $from.parent.type.name !== 'paragraph' ||
        $from.parentOffset !== $from.parent.content.size ||
        !view.hasFocus()
      )
        return;
      const text = $from.parent.textContent;
      if (!/^\/[^\s/]{0,40}$/.test(text) || text.length !== $from.parentOffset) return;
      // Escape commits to literal text for this slash, even if later input
      // happens to match a command (for example a filesystem path).
      const pos = $from.before();
      if (
        !slash &&
        !resume &&
        pos < previous.content.size &&
        previous.nodeAt(pos)?.firstChild?.text?.startsWith('/')
      )
        return;
      const block = view.nodeDOM(pos);
      if (block instanceof HTMLElement && (!resume || block === resume))
        open({ element: block, doc, kind: 'slash', query: text.slice(1).toLowerCase() });
    };
    // A candidate Enter belongs to the IME. Read the committed paragraph
    // only after ProseMirror has handled compositionend on this same view.
    const finish = () => {
      const block = composingSlash.current;
      composingSlash.current = null;
      if (block) update(block);
    };
    const stop = subscribe(update);
    dom.addEventListener('compositionend', finish);
    dom.addEventListener('pointermove', hover);
    document.addEventListener('pointermove', leave);
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('focusin', dismiss, true);
    dom.addEventListener('compositionstart', dismiss, true);
    return () => {
      stop();
      dom.removeEventListener('compositionend', finish);
      dom.removeEventListener('pointermove', hover);
      document.removeEventListener('pointermove', leave);
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('focusin', dismiss, true);
      dom.removeEventListener('compositionstart', dismiss, true);
    };
  }, [view, subscribe, target, menu]);
  useLayoutEffect(() => () => drag.current?.abort(), []);
  useLayoutEffect(() => {
    if (!target || !handles.current || menu) return;
    const bar = handles.current;
    return autoUpdate(target.element, bar, () => positionHandles(bar, target.element, cell));
  }, [cell, target, menu]);

  const choices = (): Array<{
    label: string;
    disabled: boolean;
    run: () => void;
    Icon?: typeof Plus | null;
  }> => {
    if (
      view.isDestroyed ||
      !menu ||
      menu.doc !== view.state.doc ||
      !view.dom.contains(menu.element)
    )
      return [];
    const { kind, element } = menu;
    if (kind !== 'insert' && kind !== 'slash') return axisActions(view, element, kind, t);
    const block = blockPosition(view, element);
    if (!block) return [];
    const end = block.pos + block.node.nodeSize;
    return insertChoices(view, ctx, t, slash ? block.pos : end, end).filter((item) =>
      item.label.toLowerCase().includes(menu.query),
    );
  };
  const items = choices();
  const enabled = items.filter((item) => !item.disabled);
  const active = enabled[cursor] ?? enabled[0];
  const visible = !!active;
  function run(item: typeof active) {
    if (
      !item ||
      item.disabled ||
      view.isDestroyed ||
      view.composing ||
      !view.editable ||
      menu?.doc !== view.state.doc
    )
      return;
    open(null);
    setTarget(null);
    view.focus();
    item.run();
  }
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
    }
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || view.composing) {
        e.stopPropagation();
        return;
      }
      if (e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey) return;
      if (e.key === 'Escape' || e.key === 'Tab') {
        open(null);
        if (!slash) view.focus();
        if (e.key === 'Tab') return;
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp')
        setCursor((cursor + (e.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length);
      else if (e.key === 'Enter' && !e.shiftKey) run(active);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    const owner = slash ? view.dom : list;
    owner.addEventListener('keydown', key, true);
    return () => {
      owner.removeEventListener('keydown', key, true);
      if (slash) {
        view.dom.removeAttribute('aria-controls');
        view.dom.removeAttribute('aria-activedescendant');
      }
    };
  });
  function start(e: React.PointerEvent, axis: Axis) {
    if (!target || e.button !== 0 || view.composing || !view.editable) return;
    if (drag.current || (!e.isPrimary && e.pointerType)) return;
    const source = target.element;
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
        setTarget(null);
        if (
          view.isDestroyed ||
          view.state.doc !== target.doc ||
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
          if (tr) view.dispatch(closeHistory(tr));
        } else {
          const to =
            dest instanceof HTMLTableRowElement
              ? dest.rowIndex
              : (dest as HTMLTableCellElement).cellIndex;
          moveCell(cellState(view, source), axis, to, (tr) => view.dispatch(closeHistory(tr)));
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
        onClick={() => {
          if (
            target &&
            !view.composing &&
            target.doc === view.state.doc &&
            view.dom.contains(target.element)
          )
            open({ ...target, kind, query: '' });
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
              onClick={() => run(item)}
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
