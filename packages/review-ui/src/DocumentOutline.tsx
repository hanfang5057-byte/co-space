import { useEffect, useRef } from 'react';
import { ListTree, X } from 'lucide-react';
import type { DocumentOutlineHeading } from './document-outline.ts';
import type { Translator } from './locale.ts';

export function DocumentOutline({
  headings,
  activeIndex,
  onJump,
  onClose,
  t,
  overlay = false,
  style,
}: {
  headings: DocumentOutlineHeading[];
  activeIndex: number;
  onJump(heading: DocumentOutlineHeading): void;
  onClose(): void;
  t: Translator;
  overlay?: boolean;
  style?: React.CSSProperties;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const visible = headings.filter((heading) => heading.text.length > 0);
  useEffect(() => {
    const visibleIndex = visible.findIndex((heading) => heading.index === activeIndex);
    const list = listRef.current;
    const item = itemRefs.current[visibleIndex];
    if (!list || !item) return;
    const top = item.offsetTop;
    const bottom = top + item.offsetHeight;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (bottom > list.scrollTop + list.clientHeight)
      list.scrollTop = bottom - list.clientHeight;
  }, [activeIndex, visible]);
  return (
    <aside
      className={`space-outline-rail${overlay ? ' is-overlay' : ''}`}
      aria-label={t('outline.title')}
      style={style}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        onClose();
      }}
    >
      <div className="space-outline-head">
        <h2>
          <ListTree size={16} aria-hidden="true" />
          {t('outline.title')}
        </h2>
        <button
          type="button"
          className="space-outline-close"
          aria-label={t('outline.close')}
          title={t('outline.close')}
          onClick={onClose}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      {visible.length === 0 ? (
        <p className="space-outline-empty">{t('outline.empty')}</p>
      ) : (
        <div
          className="space-outline-list"
          ref={listRef}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              onClose();
              return;
            }
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            const current = itemRefs.current.findIndex((item) => item === document.activeElement);
            if (current < 0) return;
            event.preventDefault();
            const next =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? visible.length - 1
                  : Math.max(
                      0,
                      Math.min(visible.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)),
                    );
            itemRefs.current[next]?.focus();
          }}
        >
          {visible.map((heading, visibleIndex) => (
            <button
              key={`${heading.index}:${heading.text}`}
              ref={(element) => {
                itemRefs.current[visibleIndex] = element;
              }}
              type="button"
              className={`space-outline-item is-level-${heading.level}${heading.index === activeIndex ? ' is-active' : ''}`}
              aria-current={heading.index === activeIndex ? 'location' : undefined}
              title={heading.text}
              onClick={() => onJump(heading)}
            >
              <span>{heading.text}</span>
            </button>
          ))}
        </div>
      )}
      <p className="space-outline-hint">{t('outline.hint')}</p>
    </aside>
  );
}
