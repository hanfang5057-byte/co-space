import { useEffect, useId, useRef, useState } from 'react';
import { AlignLeft, ChevronDown } from 'lucide-react';
import type { DocumentWordCount as WordCount } from './document-stats.ts';
import type { Translator } from './locale.ts';

const formatCount = (value: number) =>
  String(Math.max(0, value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** Persistent footer entry plus the on-demand explanation of its counting rules. */
export function DocumentWordCount({
  count,
  editing,
  t,
}: {
  count: WordCount;
  editing: boolean;
  t: Translator;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();
  const formatted = formatCount(count.total);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', keydown);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', keydown);
    };
  }, [open]);
  return (
    <div className="space-doc-wordcount" ref={root}>
      <button
        ref={button}
        type="button"
        className={`space-wordcount-trigger${open ? ' is-active' : ''}`}
        aria-label={t('stats.toggle', { count: formatted })}
        aria-expanded={open}
        aria-controls={popoverId}
        title={t('stats.toggle', { count: formatted })}
        onClick={() => setOpen((value) => !value)}
      >
        <AlignLeft size={14} aria-hidden="true" />
        <span>{t('stats.title')}</span>
        <strong>{formatted}</strong>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {open && (
        <div
          id={popoverId}
          className="space-wordcount-pop"
          role="dialog"
          aria-label={t('stats.title')}
        >
          <div className="space-wordcount-kicker">
            <span>{editing ? t('stats.draft') : t('stats.title')}</span>
            {editing && <span className="is-live">{t('stats.live')}</span>}
          </div>
          <div className="space-wordcount-total">
            <strong>{formatted}</strong>
            <span>{t('stats.unit')}</span>
          </div>
          <div className="space-wordcount-breakdown">
            <div>
              <span>
                <i aria-hidden="true" />
                {t('stats.chinese')}
              </span>
              <b>{formatCount(count.han)}</b>
            </div>
            <div>
              <span>
                <i aria-hidden="true" />
                {t('stats.latin')}
              </span>
              <b>{formatCount(count.latin)}</b>
            </div>
          </div>
          <p>{t('stats.note')}</p>
        </div>
      )}
    </div>
  );
}
