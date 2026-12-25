import { useEffect, useId, useRef, useState } from 'react';
import {
  Trash2,
  Check,
  MessageSquare,
  MoreHorizontal,
  CircleAlert,
  LoaderCircle,
  Lock,
  Pencil,
  Send,
} from 'lucide-react';
import { SpaceDialog } from './SpaceDialog.tsx';
import type { ReviewSendAdapter } from './space-adapter.ts';
import { defaultT } from './locale.ts';
import type { ReviewController } from './use-space-review.ts';
import type { Translator } from './locale.ts';
import { EDIT_BLOCKER_KEYS } from './document-session-state.ts';

export function TrashIcon({ size = 14 }: { size?: number }) {
  return <Trash2 size={size} strokeWidth={1.8} aria-hidden="true" />;
}

export function CommentIcon({ size = 15 }: { size?: number }) {
  return <MessageSquare size={size} strokeWidth={1.8} aria-hidden="true" />;
}

export function IconButton({
  label,
  children,
  ...props
}: { label: string; children?: React.ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" aria-label={label} title={label} {...props}>
      {children}
    </button>
  );
}

/**
 * The document tools menu, shared by the Space page and the Sidebar tab.
 * Entries a surface cannot offer are simply omitted by leaving the handler out.
 * @param {object} props - export state, optional review/preferences/page handlers, and the translator.
 * @returns {React.ReactElement} the trigger and its menu panel.
 */
export function ReviewToolsMenu({
  exporting,
  onExport,
  onReview,
  onPreferences,
  onOpenPage,
  canExport,
  t,
}: {
  exporting: boolean;
  onExport(format: 'md' | 'docx'): void;
  onReview?: () => void;
  onPreferences?: () => void;
  onOpenPage?: () => void;
  canExport: boolean;
  t(key: string): string;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null),
    triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelId = useId();
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', keydown);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', keydown);
    };
  }, [open]);
  const run = (action?: () => void) => {
    setOpen(false);
    action?.();
  };
  return (
    <div className="space-tools-menu" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="space-tools-menu-trigger"
        aria-label={t('toolbar.more')}
        title={t('toolbar.more')}
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((value) => !value)}
      >
        <MoreHorizontal size={19} aria-hidden="true" />
      </button>
      {open && (
        <div id={panelId} className="space-tools-menu-panel">
          {onReview && (
            <button type="button" onClick={() => run(onReview)}>
              {t('agentPrompt.reviewAction')}
            </button>
          )}
          {onPreferences && (
            <button type="button" onClick={() => run(onPreferences)}>
              {t('collab.open')}
            </button>
          )}
          {onOpenPage && (
            <button type="button" onClick={() => run(onOpenPage)}>
              {t('toolbar.openPage')}
            </button>
          )}
          {canExport && (
            <>
              <div className="space-tools-menu-divider" role="separator" />
              <p>{t('export.button')}</p>
              <button type="button" disabled={exporting} onClick={() => run(() => onExport('md'))}>
                Markdown <span>.md / .zip</span>
              </button>
              <button
                type="button"
                disabled={exporting}
                onClick={() => run(() => onExport('docx'))}
              >
                Word <span>.docx</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ReviewZoomControls({
  review,
  t = defaultT,
}: {
  review: ReviewController;
  t?: Translator;
}) {
  const { zoom, setZoom } = review;
  return (
    <div className="space-zoom-tools" role="group" aria-label={t('zoom.label')}>
      <button
        type="button"
        aria-label={t('zoom.out')}
        title={t('zoom.out')}
        disabled={zoom <= 0.6}
        onClick={() => setZoom((value) => Math.max(0.6, Math.round((value - 0.1) * 10) / 10))}
      >
        −
      </button>
      <span>{Math.round(zoom * 100)}%</span>
      <button
        type="button"
        aria-label={t('zoom.in')}
        title={t('zoom.in')}
        disabled={zoom >= 1.5}
        onClick={() => setZoom((value) => Math.min(1.5, Math.round((value + 0.1) * 10) / 10))}
      >
        ＋
      </button>
    </div>
  );
}

// The thumb leads with the mode: review is a lock because the body cannot be
// edited there, editing is a pencil, and the autosave cycle briefly replaces the
// pencil with its own feedback. A dirty draft keeps the pencil but turns amber,
// while a failed save gets the alert glyph, so the two never differ by colour only.
type DocumentSaveState = 'readonly' | 'editing' | 'unsaved' | 'saving' | 'saved' | 'error';

const saveStateIcons: Record<DocumentSaveState, typeof Lock> = {
  readonly: Lock,
  editing: Pencil,
  unsaved: Pencil,
  saving: LoaderCircle,
  saved: Check,
  error: CircleAlert,
};

const saveStateKeys: Record<DocumentSaveState, string> = {
  readonly: 'status.readonly',
  editing: 'status.editing',
  unsaved: 'edit.unsaved',
  saving: 'edit.saving',
  saved: 'edit.saved',
  error: 'edit.autoSaveFailedShort',
};

/**
 * The save lifecycle the header reports.
 * @param {object} review - review controller from `useSpaceReview`.
 * @returns {'readonly'|'editing'|'unsaved'|'saving'|'saved'|'error'} the state shown in the switch thumb.
 */
export function documentSaveState(
  review: ReviewController,
): 'readonly' | 'editing' | 'unsaved' | 'saving' | 'saved' | 'error' {
  if (!review?.editing) return 'readonly';
  switch (review.editSaveState) {
    case 'unsaved':
    case 'saving':
    case 'saved':
    case 'error':
      return review.editSaveState;
    default:
      return 'editing';
  }
}

/**
 * The one review/edit control, shared by the page and the Sidebar header.
 *
 * A single switch replaces the two-button segmented control: the track names the
 * current mode in small type, the thumb sits on that mode's side, and the thumb
 * carries the save state as one small icon. The header therefore spends one seat
 * on both "which mode am I in" and "is what I see saved", and the thumb's fixed
 * track keeps the controls beside it still while the state changes.
 * @param {object} props - review controller, optional surface busy flag, and translator.
 * @param {object} props.review - review controller from `useSpaceReview`.
 * @param {boolean} [props.busy] - surface-level busy state (page document actions).
 * @param {(key: string, vars?: object) => string} [props.t] - bound translator.
 * @returns {React.ReactElement} the switch, its disabled reason, and one status line for screen readers.
 */
export function ModeSwitch({
  review,
  busy = false,
  t = defaultT,
  onRequestReview,
}: {
  review: ReviewController;
  busy?: boolean;
  t?: Translator;
  onRequestReview?: () => void;
}) {
  const tipId = useId();
  const blockerTitleId = useId();
  const [blockedOpen, setBlockedOpen] = useState(false);
  const editing = review.editing === true;
  const unavailable = !review.canEdit && !editing;
  const blockers = review.editBlockers ?? [];
  const blockerSummary =
    blockers
      .map((blocker) => t(EDIT_BLOCKER_KEYS[blocker.kind], { count: blocker.count }))
      .join(' · ') || t('edit.unavailableReason');
  const hasConflict = blockers.some((blocker) => blocker.kind === 'conflicted-suggestions');
  const newer = editing && review.editDirty && review.remoteVersion != null;
  const state = editing && (review.remoteFailure || newer) ? 'error' : documentSaveState(review);
  const StateIcon = saveStateIcons[state];
  const status =
    review.remoteFailure && editing
      ? review.remoteFailure.code === 'DOCUMENT_NOT_FOUND'
        ? t('edit.remoteDeleted')
        : t('edit.remoteUnavailable')
      : newer
        ? t('edit.remoteNotice')
        : t(saveStateKeys[state]);
  const mode = editing ? t('edit.editMode') : t('edit.reviewMode');
  const hint =
    editing && (review.remoteFailure || newer)
      ? status
      : state === 'error'
        ? t('edit.autoSaveFailed')
        : unavailable
          ? blockerSummary
          : editing
            ? t('edit.autoSaveHint')
            : undefined;
  const toggle = () => {
    if (unavailable) {
      setBlockedOpen(true);
      return;
    }
    if (editing) void review.switchToReview();
    else void review.startEditing();
  };
  const control = (
    <button
      type="button"
      role="switch"
      aria-checked={editing}
      aria-disabled={unavailable ? true : undefined}
      aria-label={`${t('edit.switchLabel')}，${status}`}
      className="space-mode-switch"
      disabled={busy || review.busy}
      title={hint}
      onClick={toggle}
    >
      <span className={`space-mode-switch-knob is-${state}`} aria-hidden="true">
        <StateIcon size={12} strokeWidth={2.4} />
      </span>
      <span className="space-mode-switch-label">{mode}</span>
    </button>
  );
  return (
    <>
      {unavailable ? (
        <span
          className="space-edit-mode-option is-unavailable"
          tabIndex={0}
          aria-describedby={tipId}
          data-tooltip={blockerSummary}
        >
          {control}
          <span id={tipId} role="tooltip" className="space-edit-tooltip">
            {blockerSummary}
          </span>
        </span>
      ) : (
        control
      )}
      <SpaceDialog
        open={blockedOpen}
        onClose={() => setBlockedOpen(false)}
        labelledBy={blockerTitleId}
        title={t('edit.blockedTitle')}
        closeLabel={t('dialog.close')}
        className="space-edit-blocker-dialog"
        actions={
          <button type="button" autoFocus onClick={() => setBlockedOpen(false)}>
            {t('dialog.close')}
          </button>
        }
      >
        <p>{t('edit.blockedIntro')}</p>
        <ul className="space-edit-blocker-list">
          {blockers.map((blocker) => (
            <li key={blocker.kind}>
              <span>{t(EDIT_BLOCKER_KEYS[blocker.kind], { count: blocker.count })}</span>
              <button
                type="button"
                onClick={() => {
                  setBlockedOpen(false);
                  review.focusEditBlocker?.(blocker);
                }}
              >
                {t('edit.blockerLocate')}
              </button>
            </li>
          ))}
        </ul>
        {hasConflict && onRequestReview ? (
          <button
            type="button"
            className="space-edit-request-review"
            onClick={() => {
              setBlockedOpen(false);
              onRequestReview();
            }}
          >
            {t('edit.blockerRequestNew')}
          </button>
        ) : null}
      </SpaceDialog>
      <span className="space-visually-hidden" role="status">
        {status}
      </span>
    </>
  );
}

/**
 * The one explicit send action. It stays usable without a selected
 * conversation: the click asks before the host creates/reuses one, so comments
 * never disappear into a disabled button with no explanation.
 * @param {object} props - review controller, current conversation, optional creator, and translator.
 * @returns {React.ReactElement} the send button and its confirmation dialog.
 */
export function ReviewSendButton({
  review,
  sessionId,
  adapter = null,
  t = defaultT,
  compact = false,
}: {
  review: ReviewController;
  sessionId: string | null;
  adapter?: ReviewSendAdapter | null;
  t?: Translator;
  compact?: boolean;
}) {
  const titleId = useId(),
    groupId = useId();
  const [confirming, setConfirming] = useState(false);
  const [mode, setMode] = useState<'copy' | 'current' | 'new' | 'unavailable'>('copy');
  const sendable = review.comments.filter((item) =>
    ['pending', 'failed', 'unknown'].includes(item.status),
  );
  const unknownCount = sendable.filter((item) => item.status === 'unknown').length;
  const sendTarget = adapter?.conversation || null;
  const canCurrent = review.canSend && Boolean(sessionId);
  const canCreate = review.canCreate;
  const canCopy = review.canCopy;
  useEffect(() => {
    setConfirming(false);
  }, [review.doc?.id, sessionId, canCopy, canCreate, sendable.length === 0]);
  const disabled = review.busy || !sendable.length;
  const hint = !canCurrent && !canCreate && canCopy ? t('send.copyHint') : undefined;
  let sessionLabel = null,
    workspaceLabel = null;
  try {
    sessionLabel = sessionId && sendTarget?.getConversationLabel?.(sessionId);
  } catch {
    /* Use the session id when the catalog is unavailable. */
  }
  try {
    workspaceLabel = sessionId && sendTarget?.getWorkspaceLabel?.(sessionId);
  } catch {
    /* The workspace label is optional. */
  }
  const open = () => {
    setMode(canCurrent ? 'current' : canCreate ? 'new' : canCopy ? 'copy' : 'unavailable');
    setConfirming(true);
  };
  const confirmKey =
    mode === 'copy'
      ? 'send.copyConfirm'
      : mode === 'new'
        ? 'send.newSessionConfirm'
        : 'send.confirm';
  if (!sendable.length || (!canCurrent && !canCreate && !canCopy)) return null;
  return (
    <>
      <button
        type="button"
        className={`space-send ${compact ? 'space-send-compact' : 'space-send-header'}`}
        disabled={disabled}
        title={hint || t('send.buttonHint')}
        onClick={open}
      >
        <Send size={14} aria-hidden="true" />
        <span>{t('send.action')}</span>
      </button>
      <SpaceDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        labelledBy={titleId}
        title={t('send.chooseTitle')}
        closeLabel={t('dialog.close')}
        className="space-send-dialog"
        actions={
          <>
            <button type="button" autoFocus onClick={() => setConfirming(false)}>
              {t('comment.cancel')}
            </button>
            <button
              type="button"
              className="is-primary"
              disabled={
                review.busy ||
                !sendable.length ||
                (mode === 'current' && !canCurrent) ||
                (mode === 'new' && !canCreate)
              }
              onClick={() => {
                setConfirming(false);
                void review.send(mode);
              }}
            >
              {t(confirmKey)}
            </button>
          </>
        }
      >
        <p>{t('send.chooseDescription', { count: sendable.length })}</p>
        {unknownCount > 0 && (
          <p className="space-send-warning" role="note">
            {t('send.unknownWarning', { count: unknownCount })}
          </p>
        )}
        <fieldset className="space-send-options">
          <legend>{t('send.destination')}</legend>
          <label className="space-send-option">
            <input
              type="radio"
              name={groupId}
              value="current"
              checked={mode === 'current'}
              disabled={!canCurrent}
              onChange={() => setMode('current')}
            />
            <span>
              <strong>{t('send.currentOption')}</strong>
              <small className="space-send-conversation">
                {canCurrent && workspaceLabel && (
                  <span className="space-send-workspace">{workspaceLabel}</span>
                )}
                {canCurrent
                  ? sessionLabel || t('send.sessionId', { id: sessionId ?? '' })
                  : t('send.currentUnavailable')}
              </small>
            </span>
          </label>
          <label className="space-send-option">
            <input
              type="radio"
              name={groupId}
              value="new"
              checked={mode === 'new'}
              disabled={!canCreate}
              onChange={() => setMode('new')}
            />
            <span>
              <strong>{t('send.newOption')}</strong>
              <small>{canCreate ? t('send.newOptionHint') : t('send.newUnavailable')}</small>
            </span>
          </label>
          {canCopy && (
            <label className="space-send-option">
              <input
                type="radio"
                name={groupId}
                value="copy"
                checked={mode === 'copy'}
                onChange={() => setMode('copy')}
              />
              <span>
                <strong>{t('send.copyOption')}</strong>
                <small>{t('send.copyOptionHint')}</small>
              </span>
            </label>
          )}
        </fieldset>
      </SpaceDialog>
    </>
  );
}

/**
 * The toolbar both review surfaces share.
 *
 * The Space page and the right Sidebar tab render the same document, so their
 * chrome must not drift: this component owns the header element, the mode switch
 * (which also reports the save state on its thumb), the tools menu seat, zoom and
 * the one send action. `surface` switches only the header variant: a Sidebar
 * header is compact by construction because the tab chip already carries the
 * document title, while the document shell and its scroll container are shared
 * unchanged so the docked editor toolbar keeps one geometry. Seat order is the
 * mode/zoom group first (leftmost), then the send action, and the overflow menu
 * last — the conventional trailing "more actions" trigger.
 * @param {object} props - surface variant, optional leading/tools seats, and the review controller.
 * @param {'page'|'sidebar'} [props.surface] - which shell to render.
 * @param {React.ReactNode} [props.leading] - back control; page only, the Sidebar keeps none.
 * @param {React.ReactNode} [props.tools] - tools menu seat, rendered after the send action so the overflow trigger stays last.
 * @param {React.ReactNode} [props.viewTools] - review/edit mode controls; shared by both surfaces.
 * @param {object} props.review - review controller from `useSpaceReview`.
 * @param {string|null} [props.sessionId] - conversation that receives sent comments.
 * @param {object} [props.adapter] - host adapter supplying the send target.
 * @param {(key: string, vars?: object) => string} [props.t] - bound translator.
 * @param {boolean} [props.showSend] - whether the send action may render at all.
 * @returns {React.ReactElement} the surface toolbar.
 */
export function SpaceSurfaceHeader({
  surface = 'page',
  leading = null,
  tools = null,
  viewTools = null,
  review,
  sessionId = null,
  adapter = null,
  t = defaultT,
  showSend = true,
}: {
  surface?: 'page' | 'sidebar';
  leading?: React.ReactNode;
  tools?: React.ReactNode;
  viewTools?: React.ReactNode;
  review: ReviewController;
  sessionId?: string | null;
  adapter?: ReviewSendAdapter | null;
  t?: Translator;
  showSend?: boolean;
}) {
  const sidebar = surface === 'sidebar';
  const zoom = review?.doc ? <ReviewZoomControls review={review} t={t} /> : null;
  return (
    <header className={sidebar ? 'space-sidebar-toolbar' : 'space-top space-preview-top'}>
      {leading && <div className="space-preview-brand">{leading}</div>}
      <div className="space-header-tools" role="group" aria-label={t('toolbar.aria')}>
        {viewTools ? (
          <div className="space-toolbar-group is-view">
            {viewTools}
            {zoom}
          </div>
        ) : (
          zoom
        )}
        {showSend && (
          <ReviewSendButton
            review={review}
            sessionId={sessionId}
            adapter={adapter}
            t={t}
            compact={sidebar}
          />
        )}
        {tools}
      </div>
    </header>
  );
}
