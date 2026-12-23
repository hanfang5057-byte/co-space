import { useLayoutEffect, useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import type { Translator } from './locale.ts';

export function DraftOptions({
  notice,
  children,
  t,
}: {
  notice: string;
  children: React.ReactNode;
  t: Translator;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  // React can remove the focused action before the effect closing the panel
  // runs (e.g. retry -> saving or remote error -> comparison).
  useLayoutEffect(() => {
    const last = focused.current;
    if (!last || (last.isConnected && !last.matches(':disabled'))) return;
    focused.current = null;
    if (document.activeElement === document.body || document.activeElement === last)
      trigger.current?.focus({ preventScroll: true });
  });
  const [visible, setOpen] = useState(false);
  useEffect(() => {
    setOpen(Boolean(notice));
  }, [notice]);
  useEffect(() => {
    if (!visible) return;
    const outside = (e: PointerEvent) => {
      const target = e.target as Element;
      if (
        !panel.current?.contains(target) &&
        !trigger.current?.contains(target) &&
        !target.closest('.space-dialog-backdrop')
      )
        setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (
        e.key !== 'Escape' ||
        e.isComposing ||
        // ProseMirror prevents native Escape even when no menu is open.
        (e.defaultPrevented &&
          !(e.target instanceof Element && e.target.closest('.ProseMirror'))) ||
        document.querySelector('.space-dialog-backdrop')
      )
        return;
      if (panel.current?.contains(document.activeElement)) trigger.current?.focus();
      setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', escape);
    };
  }, [visible]);
  const label = t('edit.saveDetails');
  return (
    <>
      <button
        ref={trigger}
        className="space-save-trigger"
        type="button"
        aria-label={label}
        title={label}
        aria-expanded={visible}
        aria-controls={visible ? id : undefined}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen(!visible)}
      >
        <ChevronDown size={15} aria-hidden />
      </button>
      {visible && (
        <div
          id={id}
          ref={panel}
          onFocusCapture={(event) => {
            focused.current = event.target;
          }}
          className="space-save-popover"
          role="region"
          aria-label={label}
        >
          <div className="space-save-heading">
            <strong>{label}</strong>
            <button
              type="button"
              aria-label={t('dialog.close')}
              onClick={() => {
                setOpen(false);
                if (panel.current?.contains(document.activeElement))
                  trigger.current?.focus({ preventScroll: true });
              }}
            >
              <X size={15} aria-hidden />
            </button>
          </div>
          {children}
        </div>
      )}
    </>
  );
}
