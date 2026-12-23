import { useId, useRef, useState } from 'react';
import type { EditorView } from '@milkdown/kit/prose/view';
import { closeHistory } from '@milkdown/kit/prose/history';
import { SpaceDialog } from './SpaceDialog.tsx';

export function validHref(value: string) {
  if (!value) return false;
  try {
    const url = new URL(value, window.location.href);
    return value.startsWith('#') || ['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol);
  } catch {
    return false;
  }
}

export function linkTarget(view: EditorView) {
  const { doc, selection, schema } = view.state;
  const { $from, $to } = selection;
  const type = schema.marks.link!;
  if (
    !$from.sameParent($to) ||
    !$from.parent.inlineContent ||
    !$from.parent.type.allowsMarkType(type)
  )
    return null;
  let { from, to } = selection;
  const mark =
    type.isInSet($from.nodeAfter?.marks ?? []) ?? type.isInSet($from.nodeBefore?.marks ?? []);
  let existing: typeof mark;
  if (mark) {
    let start = $from.start(),
      end = start;
    $from.parent.forEach((node, offset) => {
      const pos = $from.start() + offset;
      if (!mark.isInSet(node.marks)) return;
      if (end !== pos) start = pos;
      end = pos + node.nodeSize;
      if (start <= from && end >= to) {
        from = start;
        to = end;
      }
    });
    if (
      from < to &&
      doc.rangeHasMark(from, to, type) &&
      mark.isInSet(doc.nodeAt(from)?.marks ?? [])
    )
      existing = mark;
  }
  return { view, doc, from, to, existing, text: doc.textBetween(from, to) };
}

export function EditorLink({
  target,
  close,
  t,
}: {
  target: NonNullable<ReturnType<typeof linkTarget>>;
  close: () => void;
  t: (key: string) => string;
}) {
  const { view, doc, from, to, existing, text } = target;
  const id = useId(),
    url = useRef<HTMLInputElement>(null),
    label = useRef<HTMLInputElement>(null);
  const [error, setError] = useState(false);
  function apply(remove: boolean) {
    if (view.isDestroyed || view.state.doc !== doc || !view.editable) {
      close();
      return;
    }
    const href = url.current!.value.trim();
    if (!remove && !validHref(href)) {
      setError(true);
      url.current!.focus();
      return;
    }
    const type = view.state.schema.marks.link!;
    const tr = closeHistory(view.state.tr);
    if (remove) tr.removeMark(from, to, type);
    else {
      const value = label.current!.value || text || href;
      if (value !== text) tr.insertText(value, from, to);
      tr.addMark(
        from,
        value === text ? to : from + value.length,
        type.create({ ...existing?.attrs, href }),
      );
      tr.removeStoredMark(type);
    }
    view.dispatch(tr.scrollIntoView());
    close();
  }
  return (
    <SpaceDialog
      open
      className="space-link-editor"
      onClose={close}
      closeOnBackdrop
      title={t('format.link')}
      labelledBy={id}
      closeLabel={t('dialog.close')}
      initialFocusRef={url}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          apply(false);
        }}
      >
        <label>
          {t('format.url')}
          <input ref={url} defaultValue={String(existing?.attrs.href ?? '')} aria-invalid={error} />
        </label>
        {error && <div role="alert">{t('format.invalid')}</div>}
        <label>
          {t('format.text')}
          <input ref={label} defaultValue={text} />
        </label>
        <div className="space-dialog-actions">
          {existing && (
            <button type="button" data-remove onClick={() => apply(true)}>
              {t('format.remove')}
            </button>
          )}
          <button className="is-primary" type="submit">
            {t('format.apply')}
          </button>
        </div>
      </form>
    </SpaceDialog>
  );
}
