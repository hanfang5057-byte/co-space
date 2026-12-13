import { createId } from '@cospace/id';
import { ServiceGate } from './ServiceGate.tsx';
import { browserDiagnosticsSnapshot } from '../../diagnostics/src/browser.ts';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { DraftGuardContext } from './service-context.ts';
import { autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import {
  Trash2,
  Check,
  X,
  MessageSquare,
  Plus,
  ArrowLeft,
  MoreHorizontal,
  CircleAlert,
  LoaderCircle,
  Lock,
  Pencil,
  Send,
  Folder,
  FileText,
  Library,
  ChevronRight,
  ChevronDown,
  Home,
  Clock3,
  StickyNote,
  Sparkles,
  Activity,
  DatabaseBackup,
  PanelLeftClose,
  PanelLeftOpen,
} from 'lucide-react';
import { BRAND, brandIcon as cospaceIcon } from '../../brand/brand.ts';
import { errorText, translate, zh } from './locale.ts';
import { displayBuildVersion } from './build-version.ts';
import { useDocumentChangeSync } from './use-document-change-sync.ts';
import { MarkdownEditor } from './markdown-editor.tsx';
import { MarkdownReview } from './MarkdownReview.tsx';
import { annotationTone, suggestionVisuals } from './annotation-tone.ts';
import {
  capturePreviewSelection,
  rangeRects,
  readSourceSpans,
  scrollSourceRange,
  sourceOffsetAtDomPoint,
  sourceRangeToDom,
} from './markdown-dom.ts';
import { rememberDocumentTitle } from './document-titles.ts';
import { sortHomeDocuments } from './home-documents.ts';
import { createDocx, exportFileName } from './export.ts';
import { useCurrentUser } from './current-user.ts';
import { annotationConnector } from './annotation-connector.ts';
import { hoverPreviewPosition } from './hover-preview.ts';
import { supportsCapability } from '../../adapter-contract/src/index.ts';
import type { AdapterBridge } from '../../adapter-contract/src/index.ts';
import { themeRootProps } from './theme/index.ts';
import type {
  ReviewComment,
  ReviewDocument,
  ReviewTreeNode,
  Suggestion,
} from '@cospace/review-core';
import { SpaceAlertDialog, SpaceDialog } from './SpaceDialog.tsx';
import userDefaultAvatar from './assets/avatars/user-default.png';
import { agentAvatars } from './agents.generated.ts';
import './space.css';

const requestId = createId;
interface HomeOption<Value extends string = string> {
  value: Value;
  label: string;
}
type HomeFilter = 'all' | 'pending';
type HomeSort = 'recent' | 'title';
const homeFilterOptions: HomeOption<HomeFilter>[] = [
  { value: 'all', label: 'home.filter.all' },
  { value: 'pending', label: 'home.filter.pending' },
];
const homeSortOptions: HomeOption<HomeSort>[] = [
  { value: 'recent', label: 'home.sort.recent' },
  { value: 'title', label: 'home.sort.title' },
];
type SpaceTreeNode = ReviewTreeNode;
interface HomeDocument {
  id: string;
  title?: string;
  pending?: number;
  updatedAt?: string | null;
}
type TreeDialog =
  | { kind: 'createFolder'; name: string; parentId: string | null; operationId: string }
  | {
      kind: 'renameFolder';
      node: Extract<SpaceTreeNode, { kind: 'folder' }>;
      name: string;
      operationId: string;
    }
  | { kind: 'renameDocument'; doc: HomeDocument; name: string };
interface DropTarget {
  nodeId?: string;
  position?: 'before' | 'inside' | 'after';
  root?: true;
}
type DiagnosticSummary = string;
function HomeSelect<Value extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: Value;
  options: readonly HomeOption<Value>[];
  onChange(value: Value): void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement | null>(null),
    trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);
  const current = options.findIndex((option) => option.value === value);
  return (
    <div className="space-home-select" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="space-home-select-trigger"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setOpen(false);
            return;
          }
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            const direction = event.key === 'ArrowDown' ? 1 : -1;
            const option = options[(current + direction + options.length) % options.length];
            if (option) onChange(option.value);
          }
        }}
      >
        <span>{options[current]?.label}</span>
        <svg aria-hidden="true" viewBox="0 0 16 16">
          <path d="m4 6 4 4 4-4" />
        </svg>
      </button>
      {open && (
        <div className="space-home-select-menu" role="listbox" aria-label={label}>
          {options.map((option) => (
            <button
              type="button"
              role="option"
              aria-selected={value === option.value}
              key={option.value}
              onClick={() => {
                onChange(option.value);
                setOpen(false);
                trigger.current?.focus();
              }}
            >
              {option.label}
              {value === option.value && <span aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
function scrollToSourceOffset(
  surface: HTMLElement | null,
  offset: number,
  markdownSource: string,
): boolean {
  if (!surface) return false;
  if (scrollSourceRange(surface, offset, offset, markdownSource)) return true;
  const wrap = surface.closest('.space-paper-wrap');
  if (!wrap) return false;
  const ratio = markdownSource.length
    ? Math.max(0, Math.min(1, offset / markdownSource.length))
    : 0;
  wrap.scrollTo({
    top: Math.max(0, surface.offsetTop + surface.offsetHeight * ratio - wrap.clientHeight * 0.3),
    behavior: 'auto',
  });
  return true;
}
const statusKeys = {
  pending: 'status.pending',
  sending: 'status.sending',
  sent: 'status.sent',
  failed: 'status.failed',
  unknown: 'status.unknown',
  processed: 'status.processed',
};
const suggestionStatusKeys = {
  pending: 'suggestion.pendingStatus',
  accepted: 'suggestion.acceptedStatus',
  rejected: 'suggestion.rejectedStatus',
  conflicted: 'suggestion.conflictedStatus',
};
const errorHasCode = (value: unknown, code: string): boolean =>
  typeof value === 'object' &&
  value !== null &&
  'code' in value &&
  Reflect.get(value, 'code') === code;
const documentCardTime = (item: Pick<ReviewDocument, 'updatedAt'>): string | null => {
  const timestamp = item.updatedAt;
  if (!timestamp || !Number.isFinite(Date.parse(timestamp))) return null;
  const locale =
    typeof document === 'undefined' ? undefined : document.documentElement.lang || undefined;
  const time = new Intl.DateTimeFormat(locale, {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(timestamp));
  return time;
};
export function renameMarkdownTitle(content: string, title: unknown): string {
  const value = String(title ?? '')
    .trim()
    .slice(0, 100);
  if (!value) throw Object.assign(new Error('Invalid title'), { code: 'INVALID_INPUT' });
  const heading = /^(#{1,6})[ \t]+(.+)$/m.exec(content);
  if (heading)
    return (
      content.slice(0, heading.index) +
      `${heading[1]} ${value}` +
      content.slice(heading.index + heading[0].length)
    );
  return `# ${value}\n\n${content}`;
}

/** Fallback translator keeps the panel renderable outside a locale seat, as in the DOM smoke test. */
const defaultT = (key: string, vars?: Record<string, string | number>) => translate(zh, key, vars);
const localBuildVersion =
  typeof __COSPACE_BUILD_VERSION__ === 'undefined' ? 'development' : __COSPACE_BUILD_VERSION__;
const debugBuild =
  typeof __COSPACE_DEBUG_BUILD__ !== 'undefined' && __COSPACE_DEBUG_BUILD__ === true;
const displayVersion = displayBuildVersion(localBuildVersion, debugBuild);

export function CospaceMark({ className = '' }: { className?: string }) {
  return <img className={className} src={cospaceIcon} alt="" aria-hidden="true" />;
}

function BrandLockup({ versionIndicator }: { versionIndicator: React.ReactNode }) {
  return (
    <div className="space-brand-lockup">
      <CospaceMark className="space-brand-lockup-icon" />
      <span className="space-brand-lockup-copy">
        <strong>{BRAND.name.en}</strong>
        <span className="space-brand-lockup-version">{versionIndicator}</span>
      </span>
    </div>
  );
}

function TrashIcon({ size = 14 }: { size?: number }) {
  return <Trash2 size={size} strokeWidth={1.8} aria-hidden="true" />;
}

function CommentIcon({ size = 15 }: { size?: number }) {
  return <MessageSquare size={size} strokeWidth={1.8} aria-hidden="true" />;
}

function IconButton({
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
                Markdown <span>.md</span>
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

/**
 * Load and drive one document's review state.
 *
 * One controller serves the Space page and the right Sidebar tab: both read the
 * same authoritative document, decide suggestions, save comments and request
 * comment processing. The controller owns no layout; the surface
 * decides where the paper, comment rail and review panel sit.
 * @param {(method: string, args?: object) => Promise<unknown>} api - plugin HTTP client.
 * @param {string | null} docId - document to review, or null for no selection.
 * @param {string | null} sessionId - conversation that receives sent comments.
 * @param {(key: string, vars?: object) => string} t - bound translator.
 * @param {{mode?: 'copy', canCreate?: boolean, openSession?: (sessionId: string) => void} | null} sendTarget - optional comment processing action mode.
 * @returns {object} review state and the actions that change it.
 */
type SpaceApi = AdapterBridge['reviewApi']['request'];
export type SpaceAdapter = AdapterBridge & {
  theme?: { tokens?: Record<string, string> };
  prompts?: { mcpReady?: boolean };
  diagnostics?: { host?: string; version?: string };
  /** Profile-level data export and restore supplied only by hosts that support backups. */
  profileBackup?: {
    /** Create a validated full-profile JSON backup. */
    export(): Promise<string>;
    /**
     * Restore a backup into an empty profile and report imported counts.
     * `preserved` counts rows the current rules cannot parse; they are kept
     * verbatim so a rescued profile never loses data.
     */
    restore(
      backupText: string,
    ): Promise<{ documents: number; folders: number; preserved?: number }>;
    /** Count stored rows this build cannot read, without exposing them. */
    integrity?(): Promise<{ documents: number; folders: number }>;
    /** Delete unreadable rows after an explicit user confirmation. */
    repair?(): Promise<{ discarded: number }>;
    /**
     * Export the profile as ordered parts, so a profile above the single-file
     * ceiling can still leave the browser. The manifest describes the files.
     */
    exportParts?(): Promise<{
      manifest: Record<string, unknown>;
      partCount: number;
      part(index: number): Promise<string>;
    }>;
    /** Restore parts produced by `exportParts`, in order. */
    restoreParts?(
      parts: string[],
    ): Promise<{ documents: number; folders: number; preserved?: number }>;
  };
  navigation?: AdapterBridge['navigation'] & {
    getDocumentId?(): string | null;
    setDocumentId?(id: string | null, options?: { replace?: boolean }): void;
    subscribeDocumentId?(listener: () => void): () => void;
    openDocumentInPage?(id: string): void;
  };
};
type ReviewSendAdapter = Pick<SpaceAdapter, 'conversation' | 'clipboard' | 'capabilities'>;

function backupErrorCode(error: unknown): string | null {
  if (error === null || typeof error !== 'object' || !('code' in error)) return null;
  return typeof error.code === 'string' ? error.code : null;
}

function backupErrorDetails(error: unknown): Record<string, unknown> | null {
  if (error === null || typeof error !== 'object' || !('details' in error)) return null;
  const details = error.details;
  return details !== null && typeof details === 'object' && !Array.isArray(details)
    ? (details as Record<string, unknown>)
    : null;
}

const megabytes = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

function SpaceProfileBackupDialog({
  adapter,
  t,
  open,
  onClose,
}: {
  adapter: SpaceAdapter;
  t: Translator;
  open: boolean;
  onClose(): void;
}) {
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [integrity, setIntegrity] = useState<{ documents: number; folders: number } | null>(null);
  const [exported, setExported] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const titleId = useId();
  const maxBytes = 32 * 1024 * 1024;
  const selectedTooLarge = selectedFiles.some((file) => file.size > maxBytes);

  useEffect(() => {
    if (!open) return;
    setExported(false);
    let active = true;
    const load = async () => {
      try {
        const value = await adapter.profileBackup?.integrity?.();
        if (active) setIntegrity(value ?? null);
      } catch {
        if (active) setIntegrity(null);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [open, adapter]);

  const download = (name: string, text: string) => {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const exportBackup = async () => {
    if (!adapter.profileBackup) return;
    setBusy(true);
    setStatus(t('backup.generating'));
    try {
      const exportParts = adapter.profileBackup.exportParts;
      if (exportParts) {
        const plan = await exportParts.call(adapter.profileBackup);
        const manifest = plan.manifest;
        const files: unknown[] = Array.isArray(manifest.files) ? manifest.files : [];
        for (let index = 0; index < plan.partCount; index += 1) {
          const text = await plan.part(index);
          const named = files[index];
          const name =
            named !== null &&
            typeof named === 'object' &&
            'name' in named &&
            typeof named.name === 'string'
              ? named.name
              : `cospace-browser-backup-part${index + 1}.json`;
          download(name, text);
          setStatus(t('backup.exportedPart', { current: index + 1, total: plan.partCount }));
        }
        const date =
          typeof manifest.exportedAt === 'string'
            ? manifest.exportedAt.slice(0, 10)
            : new Date().toISOString().slice(0, 10);
        download(
          `cospace-browser-backup-${date}.manifest.json`,
          `${JSON.stringify(manifest, null, 2)}\n`,
        );
        setStatus(t('backup.exportedParts', { count: plan.partCount }));
        setExported(true);
        return;
      }
      const backup = await adapter.profileBackup.export();
      download(`cospace-browser-backup-${new Date().toISOString().slice(0, 10)}.json`, backup);
      setStatus(t('backup.exported'));
      setExported(true);
    } catch (error: unknown) {
      const details = backupErrorDetails(error);
      const estimated =
        details && typeof details.estimatedBytes === 'number' ? details.estimatedBytes : null;
      if (backupErrorCode(error) === 'RESULT_TOO_LARGE' && estimated !== null) {
        const history = typeof details?.historyBytes === 'number' ? details.historyBytes : 0;
        setStatus(
          t('backup.tooLargeEstimate', {
            size: megabytes(estimated),
            history: megabytes(history),
          }),
        );
      } else
        setStatus(
          backupErrorCode(error) === 'RESULT_TOO_LARGE'
            ? t('backup.tooLarge')
            : t('backup.exportFailed'),
        );
    } finally {
      setBusy(false);
    }
  };

  const restoreBackup = async () => {
    if (!adapter.profileBackup || selectedFiles.length === 0 || selectedTooLarge) return;
    if (!window.confirm(t('backup.restoreConfirm'))) return;
    setBusy(true);
    setStatus(t('backup.restoring'));
    try {
      // Part names carry a zero-padded index, so a directory selection can be
      // sorted by name and joined in order.
      const ordered = selectedFiles.toSorted((left, right) => left.name.localeCompare(right.name));
      let result: { documents: number; folders: number; preserved?: number };
      if (ordered.length === 1) {
        const [file] = ordered;
        result = await adapter.profileBackup.restore(await file!.text());
      } else if (adapter.profileBackup.restoreParts) {
        const texts = await Promise.all(ordered.map((file) => file.text()));
        result = await adapter.profileBackup.restoreParts(texts);
      } else {
        throw Object.assign(new Error(t('backup.partsUnsupported')), { code: 'INVALID_INPUT' });
      }
      setStatus(
        result.preserved
          ? t('backup.restoredWithPreserved', {
              documents: result.documents,
              folders: result.folders,
              preserved: result.preserved,
            })
          : t('backup.restored', { documents: result.documents, folders: result.folders }),
      );
      setSelectedFiles([]);
      if (fileInput.current) fileInput.current.value = '';
      const inspect = adapter.profileBackup.integrity;
      const next = inspect ? await inspect.call(adapter.profileBackup).catch(() => null) : null;
      setIntegrity(next ?? null);
    } catch (error: unknown) {
      const messages: Record<string, string> = {
        ALREADY_EXISTS: t('backup.restoreExisting'),
        INVALID_INPUT: t('backup.invalid'),
        LIMIT_EXCEEDED: t('backup.restoreTooLarge'),
      };
      setStatus(messages[backupErrorCode(error) ?? ''] ?? t('backup.restoreFailed'));
    } finally {
      setBusy(false);
    }
  };

  const repairUnreadable = async () => {
    if (!adapter.profileBackup?.repair || !integrity) return;
    const count = integrity.documents;
    if (!window.confirm(t('backup.repairConfirm', { count }))) return;
    setBusy(true);
    setStatus('');
    try {
      const result = await adapter.profileBackup.repair();
      setStatus(t('backup.repaired', { count: result.discarded }));
      const inspect = adapter.profileBackup.integrity;
      const next = inspect ? await inspect.call(adapter.profileBackup).catch(() => null) : null;
      setIntegrity(next ?? null);
    } catch (error: unknown) {
      setStatus(errorText(error, t));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SpaceDialog
      open={open}
      onClose={onClose}
      labelledBy={titleId}
      title={t('backup.title')}
      closeLabel={t('backup.close')}
      closeOnBackdrop
      allowWhenBlocked
      className="space-profile-backup-dialog"
      actions={
        <>
          <button type="button" disabled={busy} onClick={onClose}>
            {t('backup.close')}
          </button>
          {selectedFiles.length > 0 && !selectedTooLarge && (
            <button
              type="button"
              className="is-primary"
              disabled={busy}
              onClick={() => void restoreBackup()}
            >
              {busy ? t('backup.restoring') : t('backup.restore')}
            </button>
          )}
        </>
      }
    >
      <p className="space-profile-backup-intro">{t('backup.intro')}</p>
      {integrity !== null && integrity.documents + integrity.folders > 0 && (
        <div className="space-profile-backup-error" role="alert">
          {integrity.documents > 0 && (
            <p>{t('backup.integrityWarning', { documents: integrity.documents })}</p>
          )}
          {integrity.folders > 0 && <p>{t('backup.repairBlocked')}</p>}
          {integrity.folders === 0 && adapter.profileBackup?.repair && (
            <>
              <button
                type="button"
                disabled={busy || !exported}
                onClick={() => void repairUnreadable()}
              >
                {t('backup.repair')}
              </button>
              <p>{t('backup.repairHint')}</p>
            </>
          )}
        </div>
      )}
      <div className="space-profile-backup-actions">
        <button type="button" disabled={busy} onClick={() => void exportBackup()}>
          <DatabaseBackup size={16} aria-hidden="true" />
          {t('backup.download')}
        </button>
        <label className="space-profile-backup-file">
          <span>{selectedFiles.length ? t('backup.replaceFile') : t('backup.selectFile')}</span>
          <input
            ref={fileInput}
            type="file"
            accept=".json,application/json"
            multiple
            disabled={busy}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              setSelectedFiles(files);
              const tooLarge = files.some((file) => file.size > maxBytes);
              setStatus(
                tooLarge
                  ? t('backup.fileTooLarge')
                  : files.length === 1
                    ? t('backup.selectedFile', { name: files[0]?.name ?? '' })
                    : files.length > 1
                      ? t('backup.selectedFiles', { count: files.length })
                      : '',
              );
            }}
          />
        </label>
      </div>
      {selectedFiles.length > 1 && (
        <p className="space-profile-backup-status">{t('backup.partsHint')}</p>
      )}
      {selectedTooLarge && (
        <p className="space-profile-backup-error" role="alert">
          {t('backup.tooLargeHelp')}
        </p>
      )}
      <p className="space-profile-backup-status" role="status" aria-live="polite">
        {status || t('backup.status')}
      </p>
    </SpaceDialog>
  );
}

export function useSpaceReview(
  api: SpaceApi,
  docId: string | null,
  sessionId: string | null,
  t: typeof defaultT = defaultT,
  adapter: ReviewSendAdapter | null = null,
  autoEditDocId: string | null = null,
) {
  const sendTarget = adapter?.conversation || null;
  const [doc, setDoc] = useState<ReviewDocument | null>(null);
  const [comments, setComments] = useState<ReviewComment[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [activeComment, setActiveComment] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [selection, setSelection] = useState<ReturnType<typeof capturePreviewSelection> | null>(
    null,
  );
  const [zoom, setZoom] = useState(1);
  const [busy, setBusy] = useState(false);
  const sendingRef = useRef(false);
  // Several actions reload from their `finally`; a result for a document the
  // user already left must never replace the one on screen.
  const activeDocIdRef = useRef<string | null>(docId);
  activeDocIdRef.current = docId;
  const [message, setMessage] = useState('');
  // Failures are reported through the shared alert dialog; `message` keeps
  // only non-blocking notices such as "prompt copied".
  const [error, setError] = useState('');
  const [editing, setEditing] = useState(false);
  const [editSaveError, setEditSaveError] = useState('');
  const [editDirty, setEditDirty] = useState(false);
  const [remoteVersion, setRemoteVersion] = useState<number | null>(null);
  const [editRevision, setEditRevision] = useState(0);
  const [editInitialContent, setEditInitialContent] = useState<string | null>(null);
  const [editSaveState, setEditSaveState] = useState<
    'idle' | 'saving' | 'saved' | 'unsaved' | 'error'
  >('idle');
  const surface = useRef<HTMLDivElement | null>(null),
    cardRefs = useRef(new Map<string, HTMLElement>()),
    commentRefs = useRef(new Map<string, HTMLElement>()),
    loadSequence = useRef(0),
    modeScrollPositions = useRef<Array<{ element: HTMLElement; top: number; left: number }> | null>(
      null,
    );
  const editorRef = useRef<{ getMarkdown(): string; focus?(): void } | null>(null);
  const editSessionRef = useRef<{
    docId: string;
    baseVersion: number;
    baseContent: string;
    revision: number;
    dirty: boolean;
    saving: Promise<unknown> | null;
    savingContent?: string | null;
    remoteVersion?: number | null;
    dismissedRemoteVersion?: number | null;
  } | null>(null);
  const autoEditInitialized = useRef(new Set());
  const snapshot = useRef<{
      signature: string;
      content?: string;
      version?: number | string;
    } | null>(null),
    busyRef = useRef(false),
    revisionRef = useRef<number | null>(null);
  const currentDocIdRef = useRef(docId);
  currentDocIdRef.current = docId;
  // Async callbacks may outlive a render; read the active locale at completion time.
  const translateNow = useRef(t);
  translateNow.current = t;
  const call = api;
  useEffect(() => {
    setZoom(1);
  }, [docId]);
  const reload = useCallback(
    async (id: string) => {
      const sequence = ++loadSequence.current;
      const next = await call('readDocument', { docId: id });
      if (sequence !== loadSequence.current) return;
      if (activeDocIdRef.current !== id) return null;
      if (
        next &&
        revisionRef.current !== null &&
        Number.isInteger(next.revision) &&
        next.revision! < revisionRef.current
      )
        return null;
      revisionRef.current =
        next && Number.isInteger(next.revision) ? (next.revision ?? null) : null;
      if (id === autoEditDocId && !autoEditInitialized.current.has(id) && next) {
        autoEditInitialized.current.add(id);
        editSessionRef.current = {
          docId: id,
          baseVersion: next.version,
          baseContent: next?.content ?? '',
          revision: 0,
          dirty: false,
          saving: null,
        };
        setEditing(true);
        setEditInitialContent(next?.content ?? '');
        setEditDirty(false);
        setEditRevision(0);
        setEditSaveState('idle');
      }
      const session = editSessionRef.current;
      if (session && session.docId === id && next?.version !== session.baseVersion) {
        if (!session.dirty && !session.saving) {
          session.baseVersion = next?.version ?? session.baseVersion;
          session.baseContent = next?.content ?? '';
          session.remoteVersion = null;
          setRemoteVersion(null);
          setEditInitialContent(next?.content ?? '');
          setEditSaveState('idle');
        } else if (
          session.dirty &&
          (!session.saving || next?.content !== session.savingContent) &&
          session.dismissedRemoteVersion !== next?.version
        ) {
          session.remoteVersion = next?.version ?? null;
          setRemoteVersion(next?.version ?? null);
        }
      }
      const nextComments = next?.comments || [];
      const signature = JSON.stringify(next);
      const contentChanged =
        !snapshot.current ||
        snapshot.current.content !== next?.content ||
        snapshot.current.version !== next?.version;
      if (snapshot.current?.signature !== signature) {
        setDoc(next);
        setComments(nextComments);
      }
      snapshot.current = { signature, content: next?.content, version: next?.version };
      if (contentChanged) setSelection(null);
      if (next?.title) rememberDocumentTitle(id, next.title, api);
      return next;
    },
    [call, autoEditDocId],
  );
  useEffect(() => {
    setEditing(false);
    editSessionRef.current = null;
    setEditInitialContent(null);
    setEditDirty(false);
    setEditRevision(0);
    setEditSaveState('idle');
    setRemoteVersion(null);
    editorRef.current = null;
    revisionRef.current = null;
    if (!docId) {
      loadSequence.current++;
      snapshot.current = null;
      setDoc(null);
      setComments([]);
      setActive(null);
      setActiveComment(null);
      setSelection(null);
      setDraft('');
      setMessage('');
      setError('');
      return;
    }
    snapshot.current = null;
    setDoc(null);
    setMessage('');
    setError('');
    reload(docId).catch((e) => setError(errorText(e, translateNow.current)));
  }, [docId, reload]);
  useEffect(
    () => () => {
      loadSequence.current++;
    },
    [],
  );
  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);
  // Suggestion ids follow submission order; review cards follow document order.
  const suggestions = useMemo(
    () => [...(doc?.suggestions || [])].sort((left, right) => (left.from ?? 0) - (right.from ?? 0)),
    [doc],
  );
  // The annotation rows are the source of truth for the UI affordance. `editable`
  // is a cached convenience flag from the host and may be stale during reloads.
  const canEdit =
    Boolean(doc) &&
    !suggestions.some((item) => ['pending', 'conflicted'].includes(item.status)) &&
    !comments.some((item) => ['pending', 'sending', 'failed', 'unknown'].includes(item.status));
  const statusText = (item: ReviewComment) =>
    statusKeys[item.status] ? t(statusKeys[item.status]) : item.status;
  const chooseCard = (id: string) => {
    setActiveComment(null);
    setActive(id);
    const item = doc?.suggestions?.find((suggestion) => suggestion.id === id);
    if (!item || !scrollToSourceOffset(surface.current, item.from, doc?.content || ''))
      setMessage(t('suggestion.unavailable'));
  };
  const perform = async <T,>(
    fn: () => Promise<T>,
    { inline = false, silent = false }: { inline?: boolean; silent?: boolean } = {},
  ) => {
    setBusy(true);
    if (inline) setMessage('');
    else if (!silent) setError('');
    try {
      return await fn();
    } catch (e) {
      const text = errorText(e, translateNow.current);
      if (inline) setMessage(text);
      else if (!silent) setError(text);
      return null;
    } finally {
      setBusy(false);
    }
  };
  const decide = (suggestionId: string, decision: 'accept' | 'reject') =>
    perform(async () => {
      if (!docId) return null;
      const result = await call('decide', {
        docId,
        suggestionId,
        decision,
        operationId: requestId(),
      });
      if (currentDocIdRef.current !== docId) return result;
      const next = result?.document;
      if (next?.id === docId && Number.isInteger(next.revision)) {
        // Publish the revision before React renders so the matching SSE event is
        // deduplicated. reload() also rejects responses older than this revision.
        if (
          next.revision !== undefined &&
          (revisionRef.current === null || next.revision >= revisionRef.current)
        ) {
          revisionRef.current = next.revision;
          const nextComments = next.comments || comments;
          const signature = JSON.stringify(next);
          const contentChanged =
            !snapshot.current ||
            snapshot.current.content !== next.content ||
            snapshot.current.version !== next.version;
          setDoc(next);
          setComments(nextComments);
          snapshot.current = { signature, content: next.content, version: next.version };
          if (contentChanged) setSelection(null);
          if (docId && next.title) rememberDocumentTitle(docId, next.title, api);
        }
      } else {
        // Older hosts may not yet return a snapshot.
        if (docId) await reload(docId);
      }
      return result;
    });
  const markEditDirty = () => {
    const session = editSessionRef.current;
    if (!session || session.docId !== docId) return;
    session.revision += 1;
    session.dirty = true;
    setEditDirty(true);
    setEditRevision(session.revision);
    setEditSaveState(session.saving ? 'saving' : 'unsaved');
  };
  const persistEdit = useCallback(
    async ({ showError = false } = {}) => {
      while (true) {
        const session = editSessionRef.current;
        if (!session || session.docId !== docId || session.baseVersion === null) {
          const error = Object.assign(new Error(t('edit.unavailable')), {
            code: 'EDIT_REQUIRES_UNANNOTATED_DOCUMENT',
          });
          if (showError) setEditSaveError(errorText(error, translateNow.current));
          throw error;
        }
        if (session.saving) {
          try {
            await session.saving;
          } catch (error) {
            if (showError) setEditSaveError(errorText(error, translateNow.current));
            throw error;
          }
          if (!session.dirty) return true;
          continue;
        }
        const content = editorRef.current?.getMarkdown();
        if (typeof content !== 'string') {
          const error = Object.assign(new Error(t('edit.editorNotReady')), {
            code: 'EDITOR_NOT_READY',
          });
          if (showError) setEditSaveError(errorText(error, translateNow.current));
          throw error;
        }
        if (content === session.baseContent) {
          session.dirty = false;
          setEditDirty(false);
          setRemoteVersion(null);
          setEditSaveState('saved');
          return true;
        }
        const revision = session.revision;
        setEditSaveState('saving');
        session.savingContent = content;
        const saving = (async () => {
          try {
            const result = await call('updateDocument', {
              docId: session.docId,
              baseVersion: session.baseVersion,
              content,
              operationId: requestId(),
            });
            if (editSessionRef.current !== session) return true;
            session.baseVersion = result?.version ?? session.baseVersion + 1;
            session.baseContent = content;
            session.remoteVersion = null;
            setRemoteVersion(null);
            session.dirty =
              session.revision !== revision || editorRef.current?.getMarkdown() !== content;
            setEditDirty(session.dirty);
            setEditSaveState(session.dirty ? 'unsaved' : 'saved');
            void reload(session.docId).catch(() => {});
            return true;
          } catch (error) {
            if (editSessionRef.current === session) {
              session.dirty = true;
              setEditDirty(true);
              setEditSaveState('error');
              if (showError) setEditSaveError(errorText(error, translateNow.current));
            }
            throw error;
          } finally {
            session.saving = null;
            session.savingContent = null;
          }
        })();
        session.saving = saving;
        await saving;
        if (!session.dirty) return true;
      }
    },
    [call, docId, reload, t],
  );
  useEffect(() => {
    if (!editing || !editDirty) return;
    const timer = setTimeout(() => {
      persistEdit().catch(() => {});
    }, 700);
    return () => clearTimeout(timer);
  }, [editing, editDirty, editRevision, persistEdit]);
  useEffect(() => {
    if (editSaveState !== 'saved') return;
    const timer = setTimeout(
      () => setEditSaveState((state) => (state === 'saved' ? 'idle' : state)),
      2200,
    );
    return () => clearTimeout(timer);
  }, [editSaveState]);
  const captureModeScroll = () => {
    const positions = [];
    for (
      let element: HTMLElement | null = surface.current;
      element && element !== document.documentElement;
      element = element.parentElement
    ) {
      const overflowY = getComputedStyle(element).overflowY;
      if (
        (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
        element.scrollHeight > element.clientHeight
      ) {
        positions.push({ element, top: element.scrollTop, left: element.scrollLeft });
      }
    }
    modeScrollPositions.current = positions.length ? positions : null;
  };
  const startEditing = () => {
    if (!canEdit || !doc || !docId) {
      setMessage(t('edit.unavailable'));
      return;
    }
    captureModeScroll();
    setMessage('');
    setEditSaveError('');
    setSelection(null);
    editSessionRef.current = {
      docId,
      baseVersion: doc.version,
      baseContent: doc.content,
      revision: 0,
      dirty: false,
      saving: null,
    };
    setEditInitialContent(doc.content);
    setEditDirty(false);
    setRemoteVersion(null);
    setEditRevision(0);
    setEditSaveState('idle');
    setEditing(true);
  };
  // `persistEdit({showError:true})` owns its own dialog, so this action stays silent to avoid stacking two modals.
  const switchToReview = () =>
    perform(
      async () => {
        if (!docId) return false;
        captureModeScroll();
        await persistEdit({ showError: true });
        setEditing(false);
        editSessionRef.current = null;
        setEditInitialContent(null);
        setEditDirty(false);
        setRemoteVersion(null);
        setEditSaveState('idle');
        editorRef.current = null;
        setEditSaveError('');
        await reload(docId);
        return true;
      },
      { silent: true },
    );
  const discardEditDraftAndReload = async () => {
    if (!docId) return false;
    try {
      const latest = await reload(docId);
      if (!latest) return false;
      editSessionRef.current = {
        docId,
        baseVersion: latest.version,
        baseContent: latest.content,
        revision: 0,
        dirty: false,
        saving: null,
      };
      setEditInitialContent(latest.content);
      setEditDirty(false);
      setRemoteVersion(null);
      setEditRevision(0);
      setEditSaveState('idle');
      setEditSaveError('');
      return true;
    } catch (error) {
      setError(errorText(error, translateNow.current));
      return false;
    }
  };
  const keepEditDraft = () => {
    const session = editSessionRef.current;
    if (session) session.dismissedRemoteVersion = remoteVersion;
    setRemoteVersion(null);
  };
  const dismissEditSaveError = () => {
    setEditSaveError('');
    setMessage('');
  };
  const addComment = () =>
    perform(
      async () => {
        if (!docId) throw Error(t('comment.required'));
        if (!selection || !draft.trim()) throw Error(t('comment.required'));
        const created = await call('createComment', {
          docId,
          quote: selection.quote,
          body: draft.trim(),
          anchor: { from: selection.from, to: selection.to, version: selection.version },
          operationId: requestId(),
        });
        setDraft('');
        await reload(docId);
        setActiveComment(created.id);
        return created;
      },
      { inline: true },
    );
  const canCopy =
    supportsCapability(adapter?.capabilities, 'clipboard.write') &&
    typeof adapter?.clipboard?.writeText === 'function';
  const canSend = supportsCapability(adapter?.capabilities, 'conversation.send');
  const canCreate =
    supportsCapability(adapter?.capabilities, 'conversation.create') &&
    sendTarget?.canCreate === true;
  const send = (
    mode: 'current' | 'new' | 'copy' | 'unavailable' = sessionId && canSend
      ? 'current'
      : canCreate
        ? 'new'
        : canCopy
          ? 'copy'
          : 'unavailable',
  ) => {
    // The dialog closes before React re-renders the disabled send button, so a
    // double click can reach this twice. The first call owns the operation until
    // it settles, which also keeps the prompt count at one.
    if (sendingRef.current) return Promise.resolve(null);
    sendingRef.current = true;
    return perform(async () => {
      if (!docId) throw Object.assign(new Error(t('send.none')), { code: 'DOCUMENT_NOT_FOUND' });
      // Unknown results are retryable only through this explicit action; the
      // caller confirms it in the send dialog.
      const ids = comments
        .filter((item) => ['pending', 'failed', 'unknown'].includes(item.status))
        .map((item) => item.id);
      if (!ids.length) throw Error(t('send.none'));
      if (mode === 'copy') {
        if (!canCopy)
          throw Object.assign(new Error(t('send.clipboardUnavailable')), {
            code: 'CLIPBOARD_UNAVAILABLE',
          });
        if (typeof adapter?.clipboard?.writeText !== 'function')
          throw Object.assign(new Error(t('send.clipboardUnavailable')), {
            code: 'CLIPBOARD_UNAVAILABLE',
          });
        const text = t('send.commentProcessingPrompt', {
          documentReference: `space:${encodeURIComponent(docId)}`,
          commentIds: JSON.stringify(ids),
        });
        await adapter.clipboard.writeText(text);
        setMessage(t('send.copied'));
        setActiveComment(null);
        return { copied: true };
      }
      if (mode !== 'current' && mode !== 'new')
        throw Object.assign(new Error(t('send.createUnavailable')), {
          code: 'SESSION_UNAVAILABLE',
        });
      if (!canSend)
        throw Object.assign(new Error(t('send.createUnavailable')), {
          code: 'SESSION_UNAVAILABLE',
        });
      // The current conversation wins. Without one, the Host resolves the most
      // recent workspace (creating a default one when necessary), creates or
      // reuses a Session, and returns the exact identity it used. The client only
      // opens that identity, so creation and retry cannot disagree.
      if (mode === 'current' && !sessionId)
        throw Object.assign(new Error(t('send.noSession')), { code: 'SESSION_UNAVAILABLE' });
      if (mode === 'new' && !canCreate)
        throw Object.assign(new Error(t('send.createUnavailable')), {
          code: 'SESSION_UNAVAILABLE',
        });
      const targetSessionId = mode === 'current' ? sessionId : undefined;
      try {
        if (typeof sendTarget?.send !== 'function')
          throw Object.assign(new Error(t('send.createUnavailable')), {
            code: 'SESSION_UNAVAILABLE',
          });
        const result = await sendTarget.send({
          intent: 'process-comments',
          documentId: docId,
          commentIds: ids,
          ...(targetSessionId
            ? { conversationId: targetSessionId }
            : {
                createConversation: true,
                ...(sessionId ? { excludeConversationId: sessionId } : {}),
              }),
          requestId: requestId(),
        });
        if (
          !targetSessionId &&
          result?.createdConversation &&
          result.conversationId &&
          typeof sendTarget?.open === 'function'
        )
          void Promise.resolve(sendTarget.open(result.conversationId)).catch((error: unknown) => {
            setError(errorText(error, translateNow.current));
          });
        return result;
      } finally {
        await reload(docId);
        setActiveComment(null);
      }
    }).finally(() => {
      sendingRef.current = false;
    });
  };
  const deleteComment = (id: string) =>
    perform(async () => {
      if (!docId)
        throw Object.assign(new Error(t('comment.required')), { code: 'DOCUMENT_NOT_FOUND' });
      await call('deleteComment', { docId, commentId: id, operationId: requestId() });
      setActiveComment(null);
      await reload(docId);
    });
  return {
    doc,
    setDoc,
    comments,
    active,
    setActive,
    activeComment,
    setActiveComment,
    draft,
    setDraft,
    selection,
    setSelection,
    zoom,
    setZoom,
    busy,
    message,
    setMessage,
    error,
    setError,
    dismissError: () => setError(''),
    surface,
    cardRefs,
    commentRefs,
    modeScrollPositions,
    reload,
    revisionRef,
    suggestions,
    statusText,
    chooseCard,
    decide,
    addComment,
    deleteComment,
    send,
    canCopy,
    canSend,
    canCreate,
    canEdit,
    editing,
    autoFocus: doc?.id === autoEditDocId,
    editSaveError,
    editDirty,
    remoteVersion,
    keepEditDraft,
    editSaveState,
    editInitialContent,
    dismissEditSaveError,
    discardEditDraftAndReload,
    editorRef,
    startEditing,
    switchToReview,
    markEditDirty,
    persistEdit,
  };
}

type ReviewController = ReturnType<typeof useSpaceReview>;
type Translator = (key: string, vars?: Record<string, string | number>) => string;
type ReviewUIComment = ReviewComment & {
  stale?: boolean;
  resolved?: { from: number; to: number } | null;
  author?: { name?: string; signedIn?: boolean; avatarUrl?: string };
};
interface RectBox {
  left: number;
  top: number;
  right?: number;
  bottom?: number;
  width: number;
  height: number;
}
interface PositionedRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}
type HighlightRect = RectBox & {
  key: string;
  kind: string;
  tone?: string;
  deleted?: boolean;
  active: boolean;
  caret: boolean;
  outline?: boolean;
  keys?: string[];
  activeRects?: HighlightRect[];
};
interface ConnectorLine {
  key: string;
  kind: string;
  tone: string;
  active: boolean;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  d: string;
}
interface RailLayout {
  positions: Record<string, number>;
  lines: ConnectorLine[];
  highlights: HighlightRect[];
  height: number;
  minHeight: number;
}
type AnnotationItem =
  | { kind: 'suggestion'; key: string; id: string; item: Suggestion; index: number }
  | { kind: 'comment'; key: string; id: string; item: ReviewUIComment };
interface ReviewSurfaceProps {
  review: ReviewController;
  user?: ReturnType<typeof useCurrentUser> | null;
  adapter?: SpaceAdapter;
  t?: Translator;
  dockEditorToolbar?: boolean;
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
}: {
  review: ReviewController;
  busy?: boolean;
  t?: Translator;
}) {
  const tipId = useId();
  const editing = review.editing === true;
  const unavailable = !review.canEdit && !editing;
  const state = documentSaveState(review);
  const StateIcon = saveStateIcons[state];
  const status = t(saveStateKeys[state]);
  const mode = editing ? t('edit.editMode') : t('edit.reviewMode');
  const hint =
    state === 'error'
      ? t('edit.autoSaveFailed')
      : unavailable
        ? t('edit.unavailableReason')
        : editing
          ? t('edit.autoSaveHint')
          : undefined;
  const toggle = () => {
    if (editing) void review.switchToReview();
    else void review.startEditing();
  };
  const control = (
    <button
      type="button"
      role="switch"
      aria-checked={editing}
      aria-label={`${t('edit.switchLabel')}，${status}`}
      className="space-mode-switch"
      disabled={busy || review.busy || unavailable}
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
          data-tooltip={t('edit.unavailableReason')}
        >
          {control}
          <span id={tipId} role="tooltip" className="space-edit-tooltip">
            {t('edit.unavailableReason')}
          </span>
        </span>
      ) : (
        control
      )}
      <span className="space-visually-hidden" role="status">
        {status}
      </span>
    </>
  );
}

/**
 * One comment balloon in the margin rail or the stacked mobile fallback.
 * @param {object} props - comment, active/checked state, and actions.
 * @returns {React.ReactElement} a Word-style comment card.
 */
/** A host running an older server may not return `resolved`; its anchor is current when not stale. */
function commentRange(comment: ReviewUIComment): { from: number; to: number } | null {
  return (
    comment.resolved ||
    (!comment.stale &&
    comment.anchor &&
    Number.isInteger(comment.anchor.from) &&
    Number.isInteger(comment.anchor.to)
      ? { from: comment.anchor.from, to: comment.anchor.to }
      : null)
  );
}

function AnnotationAvatar({
  avatarUrl,
  variant = '',
}: {
  avatarUrl?: string | null;
  variant?: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);
  const fallback = agentAvatars[variant] || userDefaultAvatar;
  return (
    <span
      className={`space-annotation-avatar${avatarUrl && !failed ? ' is-image' : ''}`}
      aria-hidden="true"
    >
      {avatarUrl && !failed ? (
        <img
          src={avatarUrl}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      ) : (
        <img src={fallback} alt="" />
      )}
    </span>
  );
}

/**
 * Render a persisted attribution: a known Agent keeps its localized name, an
 * unknown label is shown exactly as written, and `agent` reads as "AI 助手".
 *
 * A label is self-declared, so it is display text only; never derive permission
 * or identity comparison from it.
 */
function agentDisplayName(agent: string, t: Translator): string {
  const key = `agent.${agent}`;
  const translated = t(key);
  return translated === key ? agent : translated;
}

function AnnotationIdentity({
  name,
  createdAt,
  fallback,
  fallbackTime = '',
  avatarUrl = null,
  avatarVariant = '',
}: {
  name?: string | null;
  createdAt?: string | null;
  fallback: string;
  fallbackTime?: string;
  avatarUrl?: string | null;
  avatarVariant?: string;
}) {
  const displayName = name || fallback;
  const time =
    createdAt && Number.isFinite(Date.parse(createdAt))
      ? new Intl.DateTimeFormat(undefined, {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        }).format(new Date(createdAt))
      : '';
  return (
    <div className="space-annotation-identity">
      <AnnotationAvatar avatarUrl={avatarUrl} variant={avatarVariant} />
      <span className="space-annotation-byline">
        <strong>{displayName}</strong>
        {(time || fallbackTime) && (
          <time dateTime={time ? (createdAt ?? undefined) : undefined}>{time || fallbackTime}</time>
        )}
      </span>
    </div>
  );
}

function CommentBalloon({
  comment,
  author,
  active,
  busy,
  t,
  statusText,
  confirming,
  onAskDelete,
  onConfirmDelete,
  onCancelDelete,
  onActivate,
  setRef,
  style,
  className = '',
  onPointerEnter,
  onPointerLeave,
}: {
  comment: ReviewUIComment;
  author?: ReviewUIComment['author'] | null;
  active: boolean;
  busy: boolean;
  t: Translator;
  statusText(comment: ReviewComment): string;
  confirming: boolean;
  onAskDelete(id: string): void;
  onConfirmDelete(id: string): void;
  onCancelDelete(): void;
  onActivate(id: string): void;
  setRef(id: string, element: HTMLElement | null): void;
  style?: React.CSSProperties;
  className?: string;
  onPointerEnter?: React.PointerEventHandler<HTMLElement>;
  onPointerLeave?: React.PointerEventHandler<HTMLElement>;
}) {
  const visibleStatus = comment.status;
  const locked = busy || comment.status === 'sending';
  const status =
    comment.status === 'pending'
      ? comment.stale
        ? t('comment.staleStatus')
        : null
      : `${statusText(comment)}${comment.stale ? t('comment.stale') : ''}`;
  const authorName = author?.name || (author?.signedIn ? t('comment.accountUser') : null);
  return (
    <article
      className={`space-annotation-balloon space-comment-balloon${active ? ' is-active' : ''}${comment.stale ? ' is-stale' : ''}${confirming ? ' is-confirming' : ''} ${className}`}
      data-comment-id={comment.id}
      ref={(el) => setRef(comment.id, el)}
      style={style}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onClick={() => onActivate(comment.id)}
    >
      <AnnotationIdentity
        name={authorName}
        avatarUrl={author?.avatarUrl}
        createdAt={comment.createdAt}
        fallback={t('comment.author')}
      />
      {status && (
        <div className="space-annotation-head">
          <span className={`space-comment-status is-${visibleStatus}`}>{status}</span>
        </div>
      )}
      <p className="space-comment-body">{comment.body}</p>
      {(comment.processing?.suggestions?.length || 0) > 0 && (
        <div className="space-comment-processing-meta">
          {t('comment.relatedSuggestions', {
            states: (comment.processing?.suggestions || [])
              .map((item) =>
                suggestionStatusKeys[item.status]
                  ? t(suggestionStatusKeys[item.status])
                  : item.status,
              )
              .join('、'),
          })}
        </div>
      )}
      <button
        type="button"
        className="space-annotation-action space-comment-delete-icon"
        disabled={locked}
        aria-label={t('comment.delete')}
        title={t('comment.delete')}
        onClick={(event) => {
          event.stopPropagation();
          onAskDelete(comment.id);
        }}
      >
        <Trash2 size={18} strokeWidth={2} aria-hidden="true" />
      </button>
      {confirming && (
        <div
          className="space-comment-footer is-confirming"
          onClick={(event) => event.stopPropagation()}
        >
          <span className="space-comment-confirm-text">{t('comment.deleteConfirm')}</span>
          <button
            type="button"
            className="space-comment-delete is-danger"
            disabled={locked}
            onClick={() => onConfirmDelete(comment.id)}
          >
            {t('comment.delete')}
          </button>
          <button
            type="button"
            className="space-comment-delete"
            disabled={locked}
            onClick={() => onCancelDelete()}
          >
            {t('comment.cancel')}
          </button>
        </div>
      )}
    </article>
  );
}

/** Render a compact decision card linked to an inline preview difference. */
function SuggestionBalloon({
  item,
  active,
  busy,
  t,
  onActivate,
  onDecide,
  setRef,
  style,
  className = '',
  onPointerEnter,
  onPointerLeave,
}: {
  item: Suggestion;
  active: boolean;
  busy: boolean;
  t: Translator;
  onActivate(): void;
  onDecide(decision: 'accept' | 'reject'): void;
  setRef(id: string, element: HTMLElement | null): void;
  style?: React.CSSProperties;
  className?: string;
  onPointerEnter?: React.PointerEventHandler<HTMLElement>;
  onPointerLeave?: React.PointerEventHandler<HTMLElement>;
}) {
  const conflicted = item.status === 'conflicted';
  const agent =
    item.author && ['workbuddy', 'claude', 'codex', 'deepseek', 'glm'].includes(item.author)
      ? item.author
      : 'agent';
  return (
    <article
      className={`space-annotation-balloon space-suggestion-balloon${active ? ' is-active' : ''}${conflicted ? ' is-conflicted' : ''} ${className}`}
      data-suggestion-card={item.id}
      ref={(el) => setRef(item.id, el)}
      style={style}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onClick={onActivate}
    >
      <div className="space-suggestion-head">
        <AnnotationIdentity
          name={agentDisplayName(agent, t)}
          avatarVariant={agent}
          createdAt={item.createdAt}
          fallback={t('agent.agent')}
          fallbackTime={t('suggestion.unknownTime')}
        />
        {!conflicted && (
          <div className="space-suggestion-actions">
            <button
              type="button"
              className="space-annotation-action is-accept"
              disabled={busy}
              aria-label={t('action.accept')}
              title={t('action.accept')}
              onClick={(event) => {
                event.stopPropagation();
                onDecide('accept');
              }}
            >
              <Check size={18} strokeWidth={2} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="space-annotation-action is-reject"
              disabled={busy}
              aria-label={t('action.reject')}
              title={t('action.reject')}
              onClick={(event) => {
                event.stopPropagation();
                onDecide('reject');
              }}
            >
              <X size={18} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
      <div className="space-suggestion-change">
        <p>{item.explanation?.trim() || t('suggestion.noExplanation')}</p>
      </div>
      {conflicted && (
        <div className="space-suggestion-meta">
          <span className="space-suggestion-conflict">{t('suggestion.conflicted')}</span>
        </div>
      )}
    </article>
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

/**
 * Read one document and hand the exported bytes to the host save capability.
 *
 * Both surfaces export the same accepted content through the same path, so a
 * Sidebar export and a page export cannot diverge. The caller owns the failure
 * message because each surface reports errors in its own place.
 * @param {object} options - document id and the host adapter.
 * @param {string|null} options.docId - document to export.
 * @param {object} options.adapter - adapter exposing `reviewApi.request` and `files.saveExport`.
 * @returns {{exporting: boolean, exportDocument: (format: 'md'|'docx') => Promise<boolean>}} export state and action.
 */
export function useDocumentExport({
  docId,
  adapter,
  t = defaultT,
}: {
  docId: string | null;
  adapter: SpaceAdapter;
  t?: Translator;
}) {
  const [exporting, setExporting] = useState(false);
  const exportDocument = useCallback(
    async (format: 'md' | 'docx'): Promise<boolean> => {
      if (!docId) return false;
      setExporting(true);
      try {
        const snapshot = await adapter.reviewApi.request('readDocument', { docId });
        if (!snapshot || typeof snapshot.content !== 'string') return false;
        const filename = exportFileName(
          snapshot.title || t('export.untitled'),
          format,
          t('export.untitled'),
        );
        const file =
          format === 'md'
            ? {
                name: filename,
                type: 'text/markdown;charset=utf-8',
                bytes: new TextEncoder().encode(snapshot.content),
              }
            : format === 'docx'
              ? {
                  name: filename,
                  type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                  bytes: new Uint8Array(await createDocx(snapshot.content).arrayBuffer()),
                }
              : null;
        if (
          !file ||
          !supportsCapability(adapter.capabilities, 'files.export.save') ||
          typeof adapter.files?.saveExport !== 'function'
        )
          return false;
        return (await adapter.files.saveExport(file)) === true;
      } catch {
        return false;
      } finally {
        setExporting(false);
      }
    },
    [docId, adapter, t],
  );
  return { exporting, exportDocument };
}

/**
 * The Agent handoff dialog: CoSpace cannot start an Agent turn on its own, so
 * both surfaces show the exact prompt for the user to paste into the composer.
 * @param {object} props - pending task, host adapter, translator, and close handler.
 * @param {{kind: 'create'|'review', docId?: string} | null} props.task - task the prompt is for.
 * @param {object} props.adapter - host adapter carrying the MCP readiness flag.
 * @param {(key: string, vars?: object) => string} [props.t] - bound translator.
 * @param {() => void} props.onClose - closes the dialog.
 * @returns {React.ReactElement} the prompt dialog, or null while closed.
 */
export function SpaceAgentPromptDialog({
  task,
  adapter,
  t = defaultT,
  onClose,
}: {
  task: { kind: 'create' | 'review'; docId?: string } | null;
  adapter: SpaceAdapter;
  t?: Translator;
  onClose(): void;
}) {
  const [copied, setCopied] = useState(false);
  const titleId = useId();
  useEffect(() => {
    setCopied(false);
  }, [task]);
  const promptText = task
    ? task.docId
      ? t('agentPrompt.review', {
          documentReference: `space:${encodeURIComponent(task.docId)}`,
        })
      : t('agentPrompt.create')
    : '';
  const copy = async () => {
    try {
      await copyTextWithFallback(promptText, adapter?.clipboard?.writeText);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  return (
    <SpaceDialog
      open={Boolean(task)}
      onClose={onClose}
      labelledBy={titleId}
      title={t('agentPrompt.title')}
      closeLabel={t('dialog.close')}
      actions={
        <>
          <button type="button" onClick={onClose}>
            {t('dialog.close')}
          </button>
          <button type="button" className="is-primary" onClick={copy}>
            {copied ? t('agentPrompt.copied') : t('agentPrompt.copy')}
          </button>
        </>
      }
    >
      {adapter.prompts?.mcpReady === false && <p>{t('agentPrompt.mcpMissing')}</p>}
      <textarea readOnly rows={8} value={promptText} />
    </SpaceDialog>
  );
}

/** Copy text through the async Clipboard API, falling back to the browser's
 * selection-based copy command when permission is denied by the host page. */
async function copyTextWithFallback(
  text: string,
  writeText?: (text: string) => Promise<void>,
): Promise<void> {
  try {
    if (typeof writeText === 'function') await writeText(text);
    else if (
      typeof navigator !== 'undefined' &&
      typeof navigator.clipboard?.writeText === 'function'
    )
      await navigator.clipboard.writeText(text);
    else throw new Error('Clipboard API unavailable');
    return;
  } catch {
    /* Fall through to the user-gesture-compatible legacy path. */
  }
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.opacity = '0';
  document.body.appendChild(field);
  field.select();
  field.setSelectionRange(0, field.value.length);
  const copied = document.execCommand('copy');
  field.remove();
  if (!copied) throw new Error('Clipboard write failed');
}

/**
 * Read, edit and save the standing instructions the Agent follows.
 *
 * The preference belongs to the document, not to one entry point, so the Space
 * page and the Sidebar tab drive the same controller: whichever surface opens
 * it reads the accepted text, and both save with the same base version and
 * operation id. The draft is kept here rather than in the surface so closing
 * either dialog never leaves a half-saved copy behind.
 * @param {object} options - document id, host adapter, and translator.
 * @param {string|null} options.docId - document the document-scoped text belongs to.
 * @param {object} options.adapter - adapter exposing `reviewApi.request`.
 * @param {(key: string, vars?: object) => string} [options.t] - bound translator.
 * @returns {object} open state, draft text, save state and the actions that drive them.
 */
export function useDocumentPreferences({
  docId,
  adapter,
  t = defaultT,
}: {
  docId: string | null;
  adapter: SpaceAdapter;
  t?: Translator;
}) {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<'global' | 'document'>('document');
  const [settings, setSettings] = useState<{
    global: { content: string; version: number } | null;
    document: { content: string; version: number } | null;
  } | null>(null);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [busy, setBusy] = useState(false);
  const saved = scope === 'global' ? settings?.global : settings?.document;
  const read = useCallback(
    async (scope: 'global' | 'document') => {
      const result = await adapter.reviewApi.request('readCollaboration', {
        docId: scope === 'document' ? (docId ?? undefined) : undefined,
      });
      const parseInstruction = (value: unknown) =>
        value &&
        typeof value === 'object' &&
        'content' in value &&
        typeof value.content === 'string'
          ? {
              content: value.content,
              version:
                typeof Reflect.get(value, 'version') === 'number'
                  ? (Reflect.get(value, 'version') as number)
                  : 0,
            }
          : null;
      return {
        global: parseInstruction(result.global),
        document: parseInstruction(result.document),
      };
    },
    [adapter, docId],
  );
  // Opening always reloads: another surface, another tab or the Agent may have
  // changed the text since this controller last read it.
  const openPreferences = useCallback(
    async (nextScope: 'global' | 'document' = 'document') => {
      setSettings(null);
      setError('');
      setScope(nextScope);
      setText('');
      setSaveState('idle');
      setOpen(true);
      setBusy(true);
      try {
        const next = await read(nextScope);
        setSettings(next);
        setText((nextScope === 'global' ? next.global : next.document)?.content || '');
      } catch (e) {
        setError(
          errorHasCode(e, 'METHOD_NOT_FOUND') ? t('collab.backendOutdated') : errorText(e, t),
        );
      } finally {
        setBusy(false);
      }
    },
    [read, t],
  );
  const save = useCallback(async () => {
    const current = scope === 'global' ? settings?.global : settings?.document;
    setSaveState('saving');
    try {
      await adapter.reviewApi.request('saveInstructions', {
        scope,
        docId: scope === 'document' ? (docId ?? undefined) : undefined,
        content: text,
        baseVersion: current?.version || 0,
        operationId: requestId(),
      });
      const next = await read(scope);
      setSettings(next);
      setSaveState('saved');
    } catch (e) {
      setError(errorHasCode(e, 'METHOD_NOT_FOUND') ? t('collab.backendOutdated') : errorText(e, t));
      setSaveState('error');
    }
  }, [adapter, docId, read, scope, settings, t, text]);
  const changeText = useCallback((value: string) => {
    setError('');
    setSaveState('idle');
    setText(value);
  }, []);
  const dismiss = useCallback(() => setOpen(false), []);
  return {
    open,
    scope,
    settings,
    error,
    text,
    saveState,
    busy,
    saved,
    openPreferences,
    save,
    changeText,
    dismiss,
  };
}

/**
 * The document preference dialog, shared by the Space page and the Sidebar tab.
 * @param {object} props - controller from `useDocumentPreferences` and the translator.
 * @param {object} props.preferences - controller state and actions.
 * @param {(key: string, vars?: object) => string} [props.t] - bound translator.
 * @returns {React.ReactElement} the preference dialog, or null while closed.
 */
type DocumentPreferences = ReturnType<typeof useDocumentPreferences>;
export function SpaceDocumentPreferencesDialog({
  preferences,
  t = defaultT,
}: {
  preferences: DocumentPreferences;
  t?: Translator;
}) {
  const titleId = useId();
  const dirty =
    Boolean(preferences.settings) && preferences.text !== (preferences.saved?.content || '');
  const saveState = preferences.saveState;
  const status =
    saveState === 'saving'
      ? t('collab.saving')
      : saveState === 'saved'
        ? t('collab.saved')
        : saveState === 'error'
          ? t('collab.saveError')
          : '';
  return (
    <SpaceDialog
      open={preferences.open}
      onClose={preferences.dismiss}
      labelledBy={titleId}
      title={t('collab.documentTitle')}
      closeLabel={t('dialog.close')}
      closeOnBackdrop
      actions={
        <button
          type="button"
          className="is-primary"
          disabled={
            !dirty || saveState === 'saving' || preferences.busy || Boolean(preferences.error)
          }
          onClick={preferences.save}
        >
          {t('collab.save')}
        </button>
      }
    >
      {preferences.error && (
        <p className="space-collab-error" role="alert">
          {preferences.error}
        </p>
      )}
      {preferences.busy && !preferences.settings ? (
        <p role="status">{t('collab.loading')}</p>
      ) : (
        <>
          <textarea
            rows={8}
            maxLength={12000}
            value={preferences.text}
            onChange={(event) => preferences.changeText(event.target.value)}
            placeholder={t('collab.placeholder')}
          />
          <p className="space-collab-save-status" role="status">
            {status}
          </p>
        </>
      )}
    </SpaceDialog>
  );
}

/**
 * Coalesce overlapping comment rectangles so translucent anchor fills are
 * painted once. Keep an active range as a transparent outline over that fill.
 * @param {Array<object>} highlights - comment rectangles and zero-width carets.
 * @returns {Array<object>} non-overlapping fills plus active outlines.
 */
export function mergeCommentHighlights(highlights: HighlightRect[]): HighlightRect[] {
  const carets = highlights.filter((item) => item.caret);
  const passthrough = highlights.filter((item) => !item.caret && item.kind !== 'comment');
  const rectangles = highlights
    .filter((item) => !item.caret && item.kind === 'comment')
    .sort((a, b) => a.top - b.top || a.height - b.height || a.left - b.left);
  const merged: HighlightRect[] = [];
  for (const item of rectangles) {
    const previous = merged.at(-1);
    if (
      previous &&
      Math.abs(previous.top - item.top) <= 1 &&
      Math.abs(previous.height - item.height) <= 1 &&
      item.left <= previous.left + previous.width
    ) {
      const right = Math.max(previous.left + previous.width, item.left + item.width);
      previous.width = right - previous.left;
      previous.active = previous.active || item.active;
      previous.keys ??= [];
      previous.activeRects ??= [];
      previous.keys.push(item.key);
      if (item.active) previous.activeRects.push(item);
    } else {
      merged.push({
        ...item,
        active: false,
        keys: [item.key],
        activeRects: item.active ? [item] : [],
      });
    }
  }
  const fills: HighlightRect[] = merged.map((item) => ({
    key: `comment-fill:${(item.keys || []).join('|')}`,
    kind: 'comment',
    active: false,
    left: item.left,
    top: item.top,
    width: item.width,
    height: item.height,
    caret: false,
    keys: [],
    activeRects: [],
  }));
  const outlines = merged.flatMap((item) =>
    (item.activeRects || []).map((rect) => ({
      ...rect,
      key: `${rect.key}:active-outline`,
      active: true,
      outline: true,
    })),
  );
  return [...fills, ...passthrough, ...carets, ...outlines];
}

/**
 * The paper and one Word-style annotation rail. Suggestions and comments share
 * the same margin cards, ordered by source position, and the document keeps
 * a minimum width instead of switching to a narrow stacked layout.
 * @param {object} props - review controller, signed-in author, and translator.
 * @returns {React.ReactElement} the scrollable document body and its annotation rail.
 */
export function SpaceReviewSurface({
  review,
  user = null,
  adapter,
  t = defaultT,
  dockEditorToolbar = false,
}: ReviewSurfaceProps) {
  const [composerOpen, setComposerOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [resizeTick, setResizeTick] = useState(0);
  const [hoverPreview, setHoverPreview] = useState<{
    key: string;
    left: number;
    top: number;
  } | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [layout, setLayout] = useState<RailLayout>({
    positions: {},
    lines: [],
    highlights: [],
    height: 0,
    minHeight: 0,
  });
  const commentFieldId = useId(),
    commentTitleId = useId(),
    commentHintId = useId(),
    editSaveErrorTitleId = useId(),
    textareaRef = useRef<HTMLTextAreaElement | null>(null),
    scrollRef = useRef<HTMLElement | null>(null),
    stageRef = useRef<HTMLDivElement | null>(null),
    railRef = useRef<HTMLElement | null>(null),
    fabRef = useRef<HTMLButtonElement | null>(null),
    toolbarHostRef = useRef<HTMLDivElement | null>(null);
  // Both measure the selected range: `fabPosition` also remembers which range it
  // was measured for, and `selectionHints` is re-derived while the dialog is open.
  const [fabPosition, setFabPosition] = useState<{
    from: number;
    to: number;
    left: number;
    top: number;
  } | null>(null);
  const [selectionHints, setSelectionHints] = useState<RectBox[] | null>(null);
  const {
    doc,
    comments,
    active,
    setActive,
    activeComment,
    setActiveComment,
    draft,
    setDraft,
    selection,
    setSelection,
    zoom,
    busy,
    message,
    setMessage,
    surface,
    cardRefs,
    commentRefs,
    modeScrollPositions,
    suggestions,
    statusText,
    chooseCard,
    decide,
    addComment,
    deleteComment,
    editing,
    editInitialContent,
    editorRef,
    markEditDirty,
  } = review;
  // The controller captures scroll synchronously before changing mode. Restore
  // it once the asynchronously recreated Milkdown editor is ready.
  const restoreModeScroll = () => {
    const positions = modeScrollPositions.current;
    if (!positions?.length) return;
    modeScrollPositions.current = null;
    const restore = () => {
      for (const { element, top, left } of positions) {
        if (!element.isConnected) continue;
        element.scrollTop = top;
        element.scrollLeft = left;
      }
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restore);
    else setTimeout(restore, 0);
  };
  const visibleComments = useMemo(
    () => comments.filter((comment) => !['sent', 'processed'].includes(comment.status)),
    [comments],
  );
  const liveComments = useMemo(
    () => visibleComments.filter((comment) => commentRange(comment)),
    [visibleComments],
  );
  const staleComments = useMemo(
    () => visibleComments.filter((comment) => !commentRange(comment)),
    [visibleComments],
  );
  const hasAnnotations = suggestions.length > 0 || visibleComments.length > 0;
  const suggestionItems = useMemo<Extract<AnnotationItem, { kind: 'suggestion' }>[]>(
    () =>
      suggestions.map((item, index) => ({
        kind: 'suggestion',
        key: `suggestion:${item.id}`,
        id: item.id,
        item,
        index,
      })),
    [suggestions],
  );
  const commentItems = useMemo<Extract<AnnotationItem, { kind: 'comment' }>[]>(
    () =>
      liveComments.map((item) => ({
        kind: 'comment',
        key: `comment:${item.id}`,
        id: item.id,
        item,
      })),
    [liveComments],
  );
  const items = useMemo<AnnotationItem[]>(
    () => [...suggestionItems, ...commentItems],
    [suggestionItems, commentItems],
  );

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const update = () => setResizeTick((tick) => tick + 1);
    update();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
    observer?.observe(element);
    if (surface.current) observer?.observe(surface.current);
    window.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [doc?.content]);
  useEffect(() => {
    if (!document.fonts?.ready) return;
    let alive = true;
    void document.fonts.ready
      .then(() => {
        if (alive) setResizeTick((tick) => tick + 1);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  // Direct selection on the rendered paper is the primary comment entry point.
  // Comments are anchored to rendered Markdown text; source editing is not exposed.
  useEffect(() => {
    const element = surface.current;
    if (!element || !doc || editing) return;
    const raf: (callback: FrameRequestCallback) => number =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (callback) => window.setTimeout(() => callback(performance.now()), 0);
    const caf = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
    let frame = 0;
    const capture = () => {
      frame = 0;
      if (composerOpen) return;
      if (document.activeElement?.tagName === 'TEXTAREA') return;
      const selection = window.getSelection?.();
      if (!selection || selection.rangeCount === 0) {
        setSelection((previous) => (previous ? null : previous));
        return;
      }
      const range = selection.getRangeAt(0);
      if (range.collapsed) {
        setSelection((previous) => (previous ? null : previous));
        return;
      }
      if (!element.contains(range.commonAncestorContainer)) {
        setSelection((previous) => (previous ? null : previous));
        return;
      }
      try {
        const next = capturePreviewSelection(element, range, doc.content, doc.version);
        if (next)
          setSelection((previous) =>
            previous &&
            previous.from === next.from &&
            previous.to === next.to &&
            previous.quote === next.quote
              ? previous
              : next,
          );
      } catch {}
    };
    const schedule = () => {
      if (!frame) frame = raf(capture);
    };
    document.addEventListener('selectionchange', schedule);
    return () => {
      document.removeEventListener('selectionchange', schedule);
      if (frame) caf(frame);
    };
  }, [composerOpen, doc, editing, setSelection, surface]);

  // Balloons are absolutely placed in the gutter, aligned to their anchor's
  // first line. The same DOM ranges drive the text highlights, connector dots
  // and SVG paths, so all three stay in sync with the Markdown source.
  useLayoutEffect(() => {
    if (!hasAnnotations || !doc) {
      setLayout((previous) =>
        previous.height === 0 &&
        !previous.lines.length &&
        !previous.highlights?.length &&
        !Object.keys(previous.positions).length
          ? previous
          : { positions: {}, lines: [], highlights: [], height: 0, minHeight: 0 },
      );
      return;
    }
    const stage = stageRef.current,
      paper = surface.current,
      rail = railRef.current;
    if (!stage || !paper || !rail) return;
    const stageRect = stage.getBoundingClientRect();
    const scale = zoom;
    const paperRect = paper.getBoundingClientRect();
    const railRect = rail.getBoundingClientRect();
    const spans = readSourceSpans(paper, doc.content);
    const activeKey =
      active != null
        ? `suggestion:${active}`
        : activeComment != null
          ? `comment:${activeComment}`
          : null;
    const anchorRects = new Map<
        string,
        {
          left: number;
          right: number;
          top: number;
          bottom: number;
          height: number;
          end: RectBox;
          tone: string;
        }
      >(),
      highlights: HighlightRect[] = [];
    const suggestionMarks = suggestionVisuals(paper);
    for (const annotation of items) {
      const range =
        annotation.kind === 'suggestion'
          ? { from: annotation.item.from, to: annotation.item.to }
          : commentRange(annotation.item);
      if (!range) continue;
      const visual = suggestionMarks.get(String(annotation.id));
      const visualEnd = annotation.kind === 'suggestion' ? visual?.end : null;
      const mapped = sourceRangeToDom(spans, range.from, range.to);
      if (!mapped && !visualEnd) continue;
      const anchorRange = visualEnd?.range || mapped!.range;
      const operationTone =
        annotation.kind === 'comment'
          ? 'comment'
          : annotationTone({
              kind: 'suggestion',
              expected: annotation.item.expected,
              replacement: annotation.item.replacement,
            });
      const tone = visualEnd?.tone || operationTone;
      const toStageRect = (rect: PositionedRect): PositionedRect => ({
        left: rect.left / scale,
        top: rect.top / scale,
        right: rect.right / scale,
        bottom: rect.bottom / scale,
        width: rect.width / scale,
        height: rect.height / scale,
      });
      const sourceRects = mapped ? rangeRects(mapped.range, stageRect).map(toStageRect) : [];
      let rects = rangeRects(anchorRange, stageRect).map(toStageRect);
      if (!rects.length) {
        const fallback = (
          mapped?.startSpan.element || anchorRange.startContainer.parentElement
        )?.getBoundingClientRect();
        if (fallback && (fallback.width || fallback.height))
          rects = [
            {
              left: (fallback.left - stageRect.left) / scale,
              top: (fallback.top - stageRect.top) / scale,
              right: (fallback.right - stageRect.left) / scale,
              bottom: (fallback.bottom - stageRect.top) / scale,
              width: fallback.width / scale,
              height: fallback.height / scale,
            },
          ];
      }
      const first = rects[0];
      const last = rects.at(-1);
      if (!first || !last) continue;
      anchorRects.set(annotation.key, {
        left: first.left,
        right: first.right,
        top: first.top,
        bottom: first.bottom,
        height: first.height,
        end: last,
        tone,
      });
      const isActive = annotation.key === activeKey;
      if (annotation.kind === 'suggestion' && visual?.ranges.length) {
        visual.ranges.forEach(({ range: markRange, tone: markTone }, markIndex) =>
          rangeRects(markRange, stageRect).forEach((rect: PositionedRect, rectIndex: number) => {
            if (rect.width > 0 && rect.height > 0)
              highlights.push({
                key: `${annotation.key}:mark:${markIndex}:${rectIndex}`,
                kind: annotation.kind,
                tone: markTone || operationTone,
                deleted: (markTone || operationTone) === 'deletion',
                active: isActive,
                left: rect.left / scale,
                top: rect.top / scale,
                width: rect.width / scale,
                height: rect.height / scale,
                caret: false,
              });
          }),
        );
      } else if (range.from === range.to) {
        highlights.push({
          key: `${annotation.key}:caret`,
          kind: annotation.kind,
          tone: operationTone,
          active: isActive,
          left: Math.max(0, first.left - 1),
          top: first.top,
          width: 2,
          height: Math.max(first.height, 18),
          caret: true,
        });
      } else {
        sourceRects.forEach((rect, index) => {
          if (rect.width > 0 && rect.height > 0)
            highlights.push({
              key: `${annotation.key}:${index}`,
              kind: annotation.kind,
              tone: operationTone,
              deleted: operationTone === 'deletion',
              active: isActive,
              left: rect.left,
              top: rect.top,
              width: rect.width,
              height: rect.height,
              caret: false,
            });
        });
      }
    }
    const mergedHighlights = mergeCommentHighlights(highlights);
    const ordered = [...items].sort((left, right) => {
      const a = anchorRects.get(left.key)?.top ?? left.item.from ?? 0;
      const b = anchorRects.get(right.key)?.top ?? right.item.from ?? 0;
      return a - b || left.key.localeCompare(right.key);
    });
    const positions: Record<string, number> = {},
      lines: ConnectorLine[] = [];
    let cursor = 8;
    for (const annotation of ordered) {
      const balloon =
        annotation.kind === 'suggestion'
          ? cardRefs.current.get(annotation.id)
          : commentRefs.current.get(annotation.id);
      if (!balloon) continue;
      const anchor = anchorRects.get(annotation.key);
      const height = balloon.offsetHeight || 0;
      const offset =
        annotation.kind === 'suggestion'
          ? annotation.item.from
          : (annotation.item.anchor?.from ?? 0);
      const sourceTop = doc!.content.length
        ? paper.offsetHeight * Math.max(0, Math.min(1, offset / doc!.content.length))
        : 0;
      const top = Math.max(anchor?.top ?? sourceTop, cursor);
      positions[annotation.key] = top;
      cursor = top + height + 10;
      if (anchor) {
        const geometry = annotationConnector(
          { right: anchor.end.right ?? anchor.right, bottom: anchor.end.bottom ?? anchor.bottom },
          (railRect.left - stageRect.left) / scale,
          top,
          height,
          (paperRect.right - stageRect.left) / scale,
        );
        lines.push({
          key: annotation.key,
          kind: annotation.kind,
          tone: anchor.tone,
          active: annotation.key === activeKey,
          ...geometry,
        });
      }
    }
    const minHeight = Math.max(paper.offsetHeight, cursor);
    setLayout((previous) => {
      if (
        JSON.stringify(previous.positions) === JSON.stringify(positions) &&
        JSON.stringify(previous.lines) === JSON.stringify(lines) &&
        JSON.stringify(previous.highlights || []) === JSON.stringify(mergedHighlights) &&
        previous.height === cursor &&
        previous.minHeight === minHeight
      )
        return previous;
      return { positions, lines, highlights: mergedHighlights, height: cursor, minHeight };
    });
  }, [
    hasAnnotations,
    items,
    suggestions,
    liveComments,
    doc?.content,
    resizeTick,
    active,
    activeComment,
    confirmDelete,
    cardRefs,
    commentRefs,
    t,
    zoom,
  ]);
  useEffect(() => {
    if (!selection) setComposerOpen(false);
  }, [selection]);
  // A draft belongs to the anchor it was typed for. A different selection, or a
  // cleared one after a reload, starts empty instead of carrying the text onto a
  // different quote.
  const selectionKey = selection
    ? `${selection.from}:${selection.to}:${selection.quote.length}`
    : null;
  useEffect(() => {
    setDraft('');
    setMessage('');
  }, [selectionKey]);
  // Keyboard path for the same action as the floating button. Word opens a new
  // comment with Ctrl+Alt+M, so keep that shortcut on every platform
  // (Cmd+Alt+M on macOS).
  useEffect(() => {
    if (editing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (!(event.metaKey || event.ctrlKey) || !event.altKey) return;
      // Alt changes `key` on macOS (Option+M is "µ"), so match the physical key.
      if (event.code !== 'KeyM' && event.key !== 'm' && event.key !== 'M') return;
      if (
        event.target instanceof Element &&
        event.target.closest('input,textarea,select,[contenteditable="true"]')
      )
        return;
      if (!selection || composerOpen || busy) return;
      event.preventDefault();
      setMessage('');
      setComposerOpen(true);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [editing, selection, composerOpen, busy, setMessage]);
  useEffect(() => {
    setConfirmDelete(null);
  }, [comments]);
  useEffect(() => {
    setHoverPreview(null);
    return () => {
      if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    };
  }, [doc?.id]);
  useLayoutEffect(() => {
    const button = fabRef.current,
      paper = surface.current;
    if (!selection || composerOpen || busy || !button || !paper) return;
    const virtual = {
      contextElement: paper,
      getBoundingClientRect() {
        const mapped = sourceRangeToDom(
          readSourceSpans(paper, doc?.content),
          selection.from,
          selection.to,
        );
        if (mapped) return mapped.range.getBoundingClientRect?.() || paper.getBoundingClientRect();
        const wrap = paper.closest('.space-paper-wrap'),
          rect = wrap?.getBoundingClientRect(),
          anchor = selection.anchor;
        if (rect && anchor && wrap) {
          const left = rect.left + anchor.x - wrap.scrollLeft,
            top = rect.top + anchor.top - wrap.scrollTop;
          return {
            x: left,
            y: top,
            left,
            right: left,
            top,
            bottom: rect.top + anchor.bottom - wrap.scrollTop,
            width: 1,
            height: Math.max(1, anchor.bottom - anchor.top),
          };
        }
        return paper.getBoundingClientRect();
      },
    };
    let alive = true;
    const update = () =>
      computePosition(virtual, button, {
        placement: 'top',
        middleware: [offset(10), flip(), shift({ padding: 8 })],
      })
        .then(({ x, y }) => {
          if (alive) setFabPosition({ from: selection.from, to: selection.to, left: x, top: y });
        })
        .catch(() => {});
    const cleanup = autoUpdate(virtual, button, update);
    return () => {
      alive = false;
      cleanup();
    };
  }, [selection, composerOpen, busy, surface, resizeTick, zoom, doc?.content]);
  // Hints under the composer are recomputed from the same source spans the
  // capture used, so a decoration, font or zoom change cannot leave them on a
  // stale rectangle while the dialog stays open.
  useLayoutEffect(() => {
    if (!composerOpen || !selection || !doc) {
      setSelectionHints((previous) => (previous ? null : previous));
      return;
    }
    const paper = surface.current,
      wrap = paper?.closest('.space-paper-wrap');
    if (!paper || !wrap) return;
    const mapped = sourceRangeToDom(
      readSourceSpans(paper, doc.content),
      selection.from,
      selection.to,
    );
    if (!mapped) {
      setSelectionHints(null);
      return;
    }
    const wrapRect = wrap.getBoundingClientRect();
    const rects = rangeRects(mapped.range, wrapRect).map((rect) => ({
      ...rect,
      left: rect.left + wrap.scrollLeft,
      top: rect.top + wrap.scrollTop,
    }));
    setSelectionHints((previous) =>
      JSON.stringify(previous) === JSON.stringify(rects) ? previous : rects,
    );
  }, [composerOpen, selection, doc, resizeTick, zoom, surface]);
  if (!doc)
    return (
      <section className="space-paper-wrap">
        <p className="space-loading" role="status">
          {review.message || t('empty.loading')}
        </p>
      </section>
    );

  const openComposer = () => {
    setMessage('');
    setComposerOpen(true);
  };
  const closeComposer = () => {
    setComposerOpen(false);
    setMessage('');
  };
  const saveComment = async () => {
    const created = await addComment();
    if (created) {
      setComposerOpen(false);
      setMessage('');
      setSelection(null);
    }
  };
  const askDelete = (id: string) => setConfirmDelete(id);
  const doDelete = async (id: string) => {
    await deleteComment(id);
    setConfirmDelete(null);
  };
  const scrollToAnchor = (id: string) => {
    const comment = liveComments.find((item) => item.id === id);
    if (comment) {
      const range = commentRange(comment);
      if (range) scrollToSourceOffset(surface.current, range.from, doc.content);
    }
  };
  const activateFromBalloon = (id: string) => {
    setActive(null);
    setActiveComment(id);
    scrollToAnchor(id);
  };
  const activateSuggestion = (id: string) => {
    setActiveComment(null);
    setActive(id);
    chooseCard(id);
  };
  const keepHover = () => {
    if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
  };
  const showHoverPreview = (
    annotation: AnnotationItem,
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    const card =
      annotation.kind === 'suggestion'
        ? cardRefs.current.get(annotation.id)
        : commentRefs.current.get(annotation.id);
    const width = card?.offsetWidth || 300;
    const height = card?.offsetHeight || 180;
    const position = {
      key: annotation.key,
      ...hoverPreviewPosition({
        pointerX: event.clientX,
        pointerY: event.clientY,
        width,
        height,
        viewportWidth: typeof window !== 'undefined' ? window.innerWidth : 1280,
        viewportHeight: typeof window !== 'undefined' ? window.innerHeight : 800,
      }),
    };
    setHoverPreview((previous) => (previous?.key === position.key ? previous : position));
  };
  const closeHover = () => {
    if (hoverTimer.current !== null) return;
    hoverTimer.current = setTimeout(() => {
      hoverTimer.current = null;
      setHoverPreview(null);
    }, 180);
  };
  const trackHover = (event: React.PointerEvent<HTMLDivElement>) => {
    // Insertions are rendered as widgets/ins nodes outside the source text
    // spans, so map their explicit suggestion id before trying source offsets.
    const suggestionId =
      event.target instanceof Element
        ? event.target.closest('[data-suggestion-id]')?.getAttribute('data-suggestion-id')
        : null;
    const insertedAnnotation =
      suggestionId == null
        ? null
        : suggestionItems.find((item) => String(item.id) === suggestionId);
    if (insertedAnnotation) {
      keepHover();
      showHoverPreview(insertedAnnotation, event);
      return;
    }
    const range = document.caretRangeFromPoint?.(event.clientX, event.clientY);
    const caretPosition = document.caretPositionFromPoint?.(event.clientX, event.clientY);
    const node = range?.startContainer || caretPosition?.offsetNode;
    const offset = range?.startOffset ?? caretPosition?.offset;
    if (!node || offset === undefined || !surface.current) {
      closeHover();
      return;
    }
    const sourceOffset = sourceOffsetAtDomPoint(surface.current, node, offset, doc.content);
    if (sourceOffset === null || !Number.isInteger(sourceOffset)) {
      closeHover();
      return;
    }
    const annotation = items.find((item) => {
      const range =
        item.kind === 'suggestion'
          ? { from: item.item.from, to: item.item.to }
          : commentRange(item.item);
      return (
        range &&
        (range.from === range.to
          ? sourceOffset === range.from
          : sourceOffset >= range.from && sourceOffset <= range.to)
      );
    });
    if (annotation) {
      keepHover();
      showHoverPreview(annotation, event);
    } else closeHover();
  };
  const handleMarkdownLinkClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const link =
      event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('a[href]') : null;
    if (!link || !surface.current?.contains(link)) return;
    const href = link.getAttribute('href')?.trim();
    if (!href) return;
    let destination;
    try {
      destination = new URL(href, window.location.href);
    } catch {
      event.preventDefault();
      return;
    }
    const current = new URL(window.location.href);
    if (
      href.startsWith('#') &&
      destination.origin === current.origin &&
      destination.pathname === current.pathname &&
      destination.search === current.search
    )
      return;
    if (['http:', 'https:', 'mailto:', 'tel:'].includes(destination.protocol)) {
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      return;
    }
    const documentId = adapter?.navigation?.parseDocumentLink?.(href);
    if (documentId) {
      event.preventDefault();
      void Promise.resolve(adapter?.navigation?.openDocument?.(documentId)).catch(
        (error: unknown) => {
          setMessage(errorText(error, t));
        },
      );
      return;
    }
    event.preventDefault();
  };
  const anchor = selection?.anchor;
  const fabBelow = (anchor?.top || 0) < 60;
  const fabLeft = Math.max(40, Math.min(anchor?.x || 0, (anchor?.wrapWidth || 120) - 40));
  // The preview counters the paper zoom so it keeps its natural size and its
  // viewport coordinates from hoverPreviewPosition apply without conversion.
  const previewZoom = 1 / (Number.isFinite(zoom) && zoom > 0 ? zoom : 1);
  // A measured position is only valid for the range it was measured for; a new
  // selection falls back to the capture-time anchor until the next measurement.
  const positionedFab =
    fabPosition &&
    selection &&
    fabPosition.from === selection.from &&
    fabPosition.to === selection.to
      ? { left: fabPosition.left, top: fabPosition.top }
      : null;
  return (
    <section
      className={`space-paper-wrap${editing ? ' is-editing' : ''}`}
      aria-label={t('paper.aria')}
      ref={scrollRef}
    >
      {editing && dockEditorToolbar && (
        <div className="space-editor-toolbar-host">
          <div className="milkdown" ref={toolbarHostRef} />
        </div>
      )}
      <div
        className={`space-doc-stage${hasAnnotations ? ' has-annotations' : ''}`}
        ref={stageRef}
        style={{ zoom }}
      >
        <div
          ref={surface}
          onClickCapture={handleMarkdownLinkClick}
          onPointerMove={editing ? undefined : trackHover}
          onPointerLeave={closeHover}
          className={`space-paper${doc.content.replace(/^# [^\r\n]*(?:\r?\n)+/, '').trim() ? '' : ' is-empty'}`}
          tabIndex={-1}
        >
          {editing ? (
            <MarkdownEditor
              key="edit"
              markdown={editInitialContent ?? doc.content}
              toolbarHostRef={dockEditorToolbar ? toolbarHostRef : null}
              editorRef={editorRef}
              onChange={markEditDirty}
              onEditorReady={restoreModeScroll}
              t={t}
              autoFocus={review.autoFocus}
            />
          ) : (
            <MarkdownReview
              key="review"
              markdown={doc.content}
              suggestions={suggestions}
              label={t('edit.contentLabel')}
              onRendered={() => setResizeTick((tick) => tick + 1)}
              onReady={restoreModeScroll}
            />
          )}
        </div>
        <div className="space-anchor-layer" aria-hidden="true">
          {layout.highlights?.map((highlight) => (
            <span
              key={highlight.key}
              className={`space-anchor-rect is-${highlight.kind} is-${highlight.tone || highlight.kind}${highlight.deleted ? ' is-deleted' : ''}${highlight.active ? ' is-active' : ''}${highlight.caret ? ' is-caret' : ''}${highlight.outline ? ' is-outline' : ''}`}
              style={{
                left: highlight.left,
                top: highlight.top,
                width: highlight.width,
                height: highlight.height,
              }}
            />
          ))}
        </div>
        {hasAnnotations && (
          <aside
            className="space-comment-rail"
            ref={railRef}
            aria-label={t('annotations.title')}
            style={{ minHeight: layout.minHeight || undefined }}
          >
            <div className="space-comment-spacer" style={{ height: layout.height || 0 }} />
            <div className="space-comment-balloons is-positioned">
              {suggestionItems.map((annotation) => (
                <SuggestionBalloon
                  key={annotation.key}
                  item={annotation.item}
                  active={active === annotation.item.id}
                  busy={busy}
                  t={t}
                  onActivate={() => activateSuggestion(annotation.item.id)}
                  onDecide={(decision) => decide(annotation.item.id, decision)}
                  onPointerEnter={keepHover}
                  onPointerLeave={closeHover}
                  setRef={(id, el) => {
                    if (el) cardRefs.current.set(id, el);
                    else cardRefs.current.delete(id);
                  }}
                  style={{
                    top: layout.positions[annotation.key],
                    visibility:
                      layout.positions[annotation.key] === undefined ? 'hidden' : undefined,
                    ...(hoverPreview?.key === annotation.key
                      ? {
                          '--hover-x': `${hoverPreview.left}px`,
                          '--hover-y': `${hoverPreview.top}px`,
                          '--preview-zoom': String(previewZoom),
                        }
                      : {}),
                  }}
                  className={hoverPreview?.key === annotation.key ? 'is-hover-preview' : ''}
                />
              ))}
              {liveComments.map((comment) => (
                <CommentBalloon
                  key={comment.id}
                  comment={comment}
                  author={user}
                  active={activeComment === comment.id}
                  busy={busy}
                  t={t}
                  statusText={statusText}
                  confirming={confirmDelete === comment.id}
                  onAskDelete={askDelete}
                  onConfirmDelete={doDelete}
                  onCancelDelete={() => setConfirmDelete(null)}
                  onActivate={activateFromBalloon}
                  onPointerEnter={keepHover}
                  onPointerLeave={closeHover}
                  setRef={(id, el) => {
                    if (el) commentRefs.current.set(id, el);
                    else commentRefs.current.delete(id);
                  }}
                  style={{
                    top: layout.positions[`comment:${comment.id}`],
                    visibility:
                      layout.positions[`comment:${comment.id}`] === undefined
                        ? 'hidden'
                        : undefined,
                    ...(hoverPreview?.key === `comment:${comment.id}`
                      ? {
                          '--hover-x': `${hoverPreview.left}px`,
                          '--hover-y': `${hoverPreview.top}px`,
                          '--preview-zoom': String(previewZoom),
                        }
                      : {}),
                  }}
                  className={
                    hoverPreview?.key === `comment:${comment.id}` ? 'is-hover-preview' : ''
                  }
                />
              ))}
            </div>
            {staleComments.length > 0 && (
              <section className="space-comment-stale" aria-label={t('comment.staleGroup')}>
                <h3>{t('comment.staleGroup')}</h3>
                <p className="space-muted">{t('comment.staleHint')}</p>
                {staleComments.map((comment) => (
                  <CommentBalloon
                    key={comment.id}
                    comment={comment}
                    author={user}
                    active={activeComment === comment.id}
                    busy={busy}
                    t={t}
                    statusText={statusText}
                    confirming={confirmDelete === comment.id}
                    onAskDelete={askDelete}
                    onConfirmDelete={doDelete}
                    onCancelDelete={() => setConfirmDelete(null)}
                    onActivate={() => {}}
                    setRef={(id, el) => {
                      if (el) commentRefs.current.set(id, el);
                      else commentRefs.current.delete(id);
                    }}
                  />
                ))}
              </section>
            )}
          </aside>
        )}
        {layout.lines.length > 0 && (
          <svg className="space-comment-lines" aria-hidden="true">
            {layout.lines.map((line) => (
              <g key={line.key} className={line.active ? 'is-active' : undefined}>
                <path
                  pathLength="1"
                  className={`space-connector-line is-${line.kind} is-${line.tone}`}
                  d={line.d}
                />
                <circle
                  className={`space-connector-dot is-origin is-${line.kind} is-${line.tone}`}
                  cx={line.x1}
                  cy={line.y1}
                  r="2"
                />
                <circle
                  className={`space-connector-dot is-target is-${line.kind} is-${line.tone}`}
                  cx={line.x2}
                  cy={line.y2}
                  r="4"
                />
              </g>
            ))}
          </svg>
        )}
      </div>
      <div className="space-comment-layer">
        {selection && !composerOpen && !busy && (
          <button
            ref={fabRef}
            type="button"
            className={`space-comment-fab${!positionedFab && fabBelow ? ' is-below' : ''}${positionedFab ? ' is-positioned' : ''}`}
            style={
              positionedFab || {
                left: fabLeft,
                top: fabBelow ? (anchor?.bottom || 0) + 10 : (anchor?.top || 0) - 10,
              }
            }
            onMouseDown={(event) => event.preventDefault()}
            onClick={openComposer}
            aria-haspopup="dialog"
            aria-keyshortcuts="Control+Alt+M Meta+Alt+M"
            aria-label={t('comment.bubble')}
            title={t('comment.shortcut')}
          >
            <CommentIcon />
            <span>{t('comment.bubble')}</span>
          </button>
        )}
        <SpaceDialog
          open={Boolean(selection && composerOpen)}
          onClose={() => {
            setComposerOpen(false);
            setMessage('');
          }}
          labelledBy={commentTitleId}
          title={t('comment.addTitle')}
          closeLabel={t('dialog.close')}
          className="space-comment-dialog"
          initialFocusRef={textareaRef}
          actions={
            selection && (
              <>
                <button type="button" onClick={closeComposer}>
                  {t('comment.cancel')}
                </button>
                <button
                  type="button"
                  className="is-primary"
                  disabled={busy || !draft.trim()}
                  onClick={saveComment}
                >
                  {t('comment.save')}
                </button>
              </>
            )
          }
        >
          {selection && (
            <>
              <p className="space-comment-selected">
                {t('comment.selected', { quote: selection.quote })}
              </p>
              <label htmlFor={commentFieldId}>{t('comment.label')}</label>
              <textarea
                ref={textareaRef}
                autoFocus
                id={commentFieldId}
                rows={4}
                maxLength={4000}
                aria-describedby={commentHintId}
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  if (message) setMessage('');
                }}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault();
                    if (!busy && draft.trim()) void saveComment();
                  }
                }}
              />
              <p id={commentHintId} className="space-comment-hint">
                {t('comment.submitHint')}
              </p>
              {message && (
                <p className="space-comment-error" role="alert">
                  {message}
                </p>
              )}
            </>
          )}
        </SpaceDialog>
        <SpaceDialog
          open={Boolean(review.editSaveError)}
          onClose={review.dismissEditSaveError}
          labelledBy={editSaveErrorTitleId}
          title={t('edit.saveErrorTitle')}
          closeLabel={t('dialog.close')}
          className="space-comment-dialog"
          actions={
            <>
              <button type="button" autoFocus onClick={review.dismissEditSaveError}>
                {t('edit.keepEditing')}
              </button>
              <button
                type="button"
                className="is-danger"
                onClick={async () => {
                  if (await review.discardEditDraftAndReload()) review.dismissEditSaveError();
                }}
              >
                {t('edit.discardAndReload')}
              </button>
            </>
          }
        >
          <p role="alert">{review.editSaveError}</p>
          <p className="space-muted">{t('edit.saveErrorKeepEditing')}</p>
        </SpaceDialog>
        {composerOpen &&
          (selectionHints || selection?.rects || []).map((rect, index) => (
            <span
              key={index}
              className="space-selection-hint"
              style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
            />
          ))}
      </div>
    </section>
  );
}

/** Shared document page used in the workbench and host document tabs. */
interface SpaceDocumentViewProps {
  review: ReviewController;
  docId: string | null;
  user: ReturnType<typeof useCurrentUser>;
  adapter: SpaceAdapter;
  sessionId: string | null;
  t?: Translator;
  surface?: 'page' | 'sidebar';
  leading?: React.ReactNode;
  busy?: boolean;
}
export function SpaceDocumentView({
  review,
  docId,
  user,
  adapter,
  sessionId,
  t = defaultT,
  surface = 'page',
  leading = null,
  busy = false,
}: SpaceDocumentViewProps) {
  const { exporting, exportDocument } = useDocumentExport({ docId, adapter, t });
  const preferences = useDocumentPreferences({ docId, adapter, t });
  const registerDraftGuard = useContext(DraftGuardContext)?.register;
  const draftState = useRef<{ review: ReviewController; preferences: DocumentPreferences } | null>(
    null,
  );
  draftState.current = { review, preferences };
  const hasDraft = Boolean(
    review.editDirty ||
    review.draft.trim() ||
    (preferences.open &&
      (preferences.busy || preferences.text !== (preferences.saved?.content || ''))),
  );
  useEffect(() => {
    if (!hasDraft) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [hasDraft]);
  useEffect(
    () =>
      registerDraftGuard?.({
        isDirty: () => {
          const state = draftState.current;
          if (!state) return false;
          const { review: current, preferences: prefs } = state;
          return Boolean(
            current.editDirty ||
            current.draft.trim() ||
            (prefs.open && (prefs.busy || prefs.text !== (prefs.saved?.content || ''))),
          );
        },
        prepare: async () => {
          const state = draftState.current;
          if (!state) return true;
          const { review: current, preferences: prefs } = state;
          if (
            current.draft.trim() ||
            (prefs.open && (prefs.busy || prefs.text !== (prefs.saved?.content || '')))
          )
            return false;
          if (current.editDirty) {
            try {
              await current.persistEdit({ showError: true });
            } catch {
              return false;
            }
          }
          return true;
        },
      }),
    [registerDraftGuard],
  );
  const [promptTask, setPromptTask] = useState<{
    kind: 'create' | 'review';
    docId?: string;
  } | null>(null);
  const [exportError, setExportError] = useState('');
  const visibleComments = review.comments.filter(
    (comment) => !['sent', 'processed'].includes(comment.status),
  );
  const tools = review.doc ? (
    <ReviewToolsMenu
      exporting={exporting}
      onExport={(format) => {
        void exportDocument(format).then((ok) => {
          if (!ok) setExportError(t('export.failed'));
        });
      }}
      onReview={
        adapter.prompts
          ? () => setPromptTask({ kind: 'review', docId: docId ?? undefined })
          : undefined
      }
      onPreferences={() => preferences.openPreferences('document')}
      onOpenPage={
        surface === 'sidebar' && Boolean(docId) && adapter.navigation?.openDocumentInPage
          ? () => adapter.navigation?.openDocumentInPage?.(docId!)
          : undefined
      }
      canExport={supportsCapability(adapter.capabilities, 'files.export.save')}
      t={t}
    />
  ) : null;
  return (
    <>
      <SpaceSurfaceHeader
        surface={surface}
        leading={leading}
        tools={tools}
        viewTools={review.doc ? <ModeSwitch review={review} busy={busy} t={t} /> : null}
        review={review}
        sessionId={sessionId}
        adapter={adapter}
        t={t}
        showSend={!review.editing && visibleComments.length > 0}
      />
      {!review.doc ? (
        <main className="space-preview-loading" aria-live="polite">
          {review.message || t('empty.loading')}
        </main>
      ) : (
        <main className="space-main">
          {review.editing && review.editDirty && review.remoteVersion !== null && (
            <div className="space-remote-change" role="status">
              <span>{t('edit.remoteChanged')}</span>
              <div>
                <button type="button" onClick={review.keepEditDraft}>
                  {t('edit.keepDraft')}
                </button>
                <button type="button" onClick={() => review.discardEditDraftAndReload()}>
                  {t('edit.loadLatest')}
                </button>
              </div>
            </div>
          )}
          <SpaceReviewSurface
            review={review}
            user={user}
            adapter={adapter}
            t={t}
            dockEditorToolbar
          />
        </main>
      )}
      <SpaceAlertDialog
        open={Boolean(exportError)}
        title={t('dialog.errorTitle')}
        description={exportError}
        closeLabel={t('dialog.close')}
        confirmLabel={t('dialog.dismiss')}
        onClose={() => setExportError('')}
      />
      <SpaceAgentPromptDialog
        task={promptTask}
        adapter={adapter}
        t={t}
        onClose={() => setPromptTask(null)}
      />
      <SpaceDocumentPreferencesDialog preferences={preferences} t={t} />
    </>
  );
}

function SpaceAppContent({
  adapter,
  t = defaultT,
  theme,
}: {
  adapter: SpaceAdapter;
  t?: Translator;
  theme?: { tokens?: Record<string, string> };
}) {
  const sessionId = adapter.conversation?.current?.id || null;
  const api: SpaceApi = adapter.reviewApi.request;
  const [documents, setDocuments] = useState<HomeDocument[]>([]),
    [tree, setTree] = useState<{ treeRevision: number; nodes: SpaceTreeNode[] }>({
      treeRevision: 0,
      nodes: [],
    }),
    [folderId, setFolderId] = useState<string | null>(null),
    [expanded, setExpanded] = useState<Record<string, boolean>>({}),
    [docId, setDocId] = useState<string | null>(
      () => adapter.navigation?.getDocumentId?.() || null,
    ),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  const [autoEditDocId, setAutoEditDocId] = useState<string | null>(null);
  const [filter, setFilter] = useState<HomeFilter>('all'),
    [sort, setSort] = useState<HomeSort>('recent');
  const homeTitleHeadingId = useId(),
    homeUpdatedHeadingId = useId();
  const [deleteTarget, setDeleteTarget] = useState<HomeDocument | null>(null);
  const [treeDialog, setTreeDialog] = useState<TreeDialog | null>(null);
  const [promptTask, setPromptTask] = useState<{
    kind: 'create' | 'review';
    docId?: string;
  } | null>(null);
  const [diagnosticSummary, setDiagnosticSummary] = useState<DiagnosticSummary | null>(null),
    [diagnosticCopyState, setDiagnosticCopyState] = useState('');
  const [profileBackupOpen, setProfileBackupOpen] = useState(false);
  const diagnosticTitleId = useId();
  const [narrowWorkbench, setNarrowWorkbench] = useState(false),
    [sidebarOpen, setSidebarOpen] = useState(() => !docId);
  const docIdRef = useRef(docId);
  docIdRef.current = docId;
  const [draggedNodeId, setDraggedNodeId] = useState<string | null>(null),
    [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const workbenchShellRef = useRef<HTMLDivElement | null>(null);
  const narrowWorkbenchRef = useRef(false);
  const deleteTitleId = useId();
  const treeDialogTitleId = useId(),
    treeDialogNameId = useId();
  const user = useCurrentUser(adapter.identity?.getCurrentUser);
  const review = useSpaceReview(api, docId, sessionId, t, adapter, autoEditDocId);
  const draftGuards = useContext(DraftGuardContext);
  const translateNow = useRef(t);
  translateNow.current = t;
  const call = api;
  useEffect(() => {
    const element = workbenchShellRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const narrow = entry.contentRect.width < 920;
      if (narrowWorkbenchRef.current !== narrow) {
        narrowWorkbenchRef.current = narrow;
        setNarrowWorkbench(narrow);
        if (!docIdRef.current) setSidebarOpen(!narrow);
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const selectDocument = useCallback(
    async (next: string | null, { replace = false }: { replace?: boolean } = {}) => {
      if (next !== docId && draftGuards && !(await draftGuards.prepare())) {
        setError(t('service.unsavedChanges'));
        return false;
      }
      adapter.navigation?.setDocumentId?.(next, { replace });
      setDocId(next || null);
      if (next) setSidebarOpen(false);
      else if (!narrowWorkbench) setSidebarOpen(true);
      return true;
    },
    [adapter.navigation, narrowWorkbench, docId, draftGuards, t],
  );
  useEffect(() => {
    if (!adapter.navigation?.getDocumentId) return;
    const navigation = adapter.navigation;
    if (!navigation) return;
    const onPopState = () => {
      void (async () => {
        const next = navigation.getDocumentId?.() || null;
        if (next !== docIdRef.current && draftGuards && !(await draftGuards.prepare())) {
          navigation.setDocumentId?.(docIdRef.current, { replace: true });
          setError(t('service.unsavedChanges'));
          return;
        }
        setDocId(next);
        if (next) setSidebarOpen(false);
      })();
    };
    window.addEventListener('popstate', onPopState);
    const unsubscribe = adapter.navigation.subscribeDocumentId?.(onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
      unsubscribe?.();
    };
  }, [adapter.navigation, draftGuards, t]);
  const documentsSnapshot = useRef<string | null>(null);
  const reloadDocs = useCallback(async () => {
    const snapshot = await call('getTreeSnapshot', {});
    const list = snapshot.documents || [];
    const signature = JSON.stringify(list);
    if (signature !== documentsSnapshot.current) {
      documentsSnapshot.current = signature;
      setDocuments(list);
    }
    setTree({ treeRevision: snapshot.treeRevision || 0, nodes: snapshot.nodes || [] });
    return list;
  }, [call]);
  useEffect(() => {
    let cancelled = false;
    reloadDocs().catch((e) => {
      if (!cancelled) setError(errorText(e, translateNow.current));
    });
    return () => {
      cancelled = true;
    };
  }, [reloadDocs]);
  useEffect(() => {
    if (!docId) return;
    const node = tree.nodes.find(
      (item): item is Extract<SpaceTreeNode, { kind: 'document' }> =>
        item.kind === 'document' && item.documentId === docId,
    );
    if (!node) return;
    const ancestors: string[] = [];
    let parent = node.parentId;
    while (parent) {
      ancestors.push(parent);
      parent = tree.nodes.find((item) => item.id === parent)?.parentId ?? null;
    }
    setExpanded((current) => ({
      ...current,
      ...Object.fromEntries(ancestors.map((id) => [id, true])),
    }));
  }, [docId, tree]);
  // Document changes reach this surface through the shared controller, the same
  // one every right-Sidebar tab mounts; the list refresh is authoritative here,
  // so a document deleted under an open page closes the page view.
  useDocumentChangeSync(adapter, {
    docId,
    revision: review.doc?.revision ?? null,
    revisionRef: review.revisionRef,
    reload: review.reload,
    onListRefresh: reloadDocs,
    onDeleted: () => {
      void selectDocument(null);
    },
  });
  const createDocumentAt = async (parentId: string | null) => {
    if (draftGuards && !(await draftGuards.prepare())) {
      setError(t('service.unsavedChanges'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      const created = await call('createDocument', {
        title: t('document.untitled'),
        parentId,
        baseTreeRevision: tree.treeRevision,
        operationId: requestId(),
      });
      if (parentId) setExpanded((current) => ({ ...current, [parentId]: true }));
      await reloadDocs();
      setAutoEditDocId(created.id);
      await selectDocument(created.id);
    } catch (e) {
      setError(errorText(e, t));
    } finally {
      setBusy(false);
    }
  };
  const newDocument = () => createDocumentAt(folderId || null);
  const createFolder = () =>
    setTreeDialog({ kind: 'createFolder', name: '', parentId: null, operationId: requestId() });
  const renameFolder = (node: Extract<SpaceTreeNode, { kind: 'folder' }>) =>
    setTreeDialog({ kind: 'renameFolder', node, name: node.name, operationId: requestId() });
  const renameDocument = (doc: HomeDocument) =>
    setTreeDialog({ kind: 'renameDocument', doc, name: doc.title || '' });
  const saveTreeDialog = async () => {
    if (!treeDialog) return;
    const name = treeDialog.name?.trim();
    if (['createFolder', 'renameFolder', 'renameDocument'].includes(treeDialog.kind) && !name)
      return;
    setBusy(true);
    try {
      if (treeDialog.kind === 'createFolder')
        await call('createFolder', {
          parentId: treeDialog.parentId,
          name,
          baseTreeRevision: tree.treeRevision,
          operationId: treeDialog.operationId,
        });
      else if (treeDialog.kind === 'renameFolder')
        await call('renameFolder', {
          nodeId: treeDialog.node.id,
          name,
          baseTreeRevision: tree.treeRevision,
          operationId: treeDialog.operationId,
        });
      else if (treeDialog.kind === 'renameDocument') {
        const current = await call('readDocument', { docId: treeDialog.doc.id });
        if (!current || !current.editable)
          throw Object.assign(new Error(t('tree.titleError')), {
            code: 'EDIT_REQUIRES_UNANNOTATED_DOCUMENT',
          });
        await call('updateDocument', {
          docId: treeDialog.doc.id,
          baseVersion: current.version,
          content: renameMarkdownTitle(current.content, name),
          operationId: requestId(),
        });
      }
      setTreeDialog(null);
      await reloadDocs();
    } catch (e) {
      if (treeDialog.kind === 'createFolder' && errorHasCode(e, 'TREE_CONFLICT'))
        await reloadDocs().catch(() => {});
      setError(errorText(e, t));
    } finally {
      setBusy(false);
    }
  };
  const deleteFolder = async (node: Extract<SpaceTreeNode, { kind: 'folder' }>) => {
    if (!window.confirm(t('tree.confirmDeleteFolder', { name: node.name }))) return;
    setBusy(true);
    try {
      await call('deleteFolder', {
        nodeId: node.id,
        baseTreeRevision: tree.treeRevision,
        operationId: requestId(),
      });
      if (folderId === node.id) setFolderId(node.parentId || null);
      await reloadDocs();
    } catch (e) {
      setError(errorText(e, t));
    } finally {
      setBusy(false);
    }
  };
  const deleteDocument = async () => {
    if (!deleteTarget) return;
    if (docId === deleteTarget.id && draftGuards && !(await draftGuards.prepare())) {
      setError(t('service.unsavedChanges'));
      return;
    }
    setBusy(true);
    setError('');
    try {
      await call('deleteDocument', { docId: deleteTarget.id, operationId: requestId() });
      await reloadDocs();
      setDeleteTarget(null);
      if (docId === deleteTarget.id) await selectDocument(null);
    } catch (e) {
      setError(errorText(e, translateNow.current));
    } finally {
      setBusy(false);
    }
  };
  const backToHome = async () => {
    if (review.editing) {
      const saved = await review.switchToReview();
      if (!saved) return false;
    }
    return selectDocument(null);
  };
  const goToSection = async (
    section: string,
    nextFilter: HomeFilter = 'all',
    nextSort: HomeSort = sort,
  ) => {
    if (docId && !(await backToHome())) return;
    setWorkbenchSection(section);
    setFolderId(null);
    setFilter(nextFilter);
    setSort(nextSort);
    if (narrowWorkbench) setSidebarOpen(false);
  };
  const pendingTotal = documents.reduce((total, item) => total + (item.pending || 0), 0);
  const shownDocuments = useMemo(() => {
    const descendants = new Set<string>();
    const visit = (id: string | null) => {
      for (const node of tree.nodes.filter((item) => (item.parentId || null) === id)) {
        if (node.kind === 'document') descendants.add(node.documentId);
        else visit(node.id);
      }
    };
    visit(folderId);
    return sortHomeDocuments(
      documents.filter(
        (item) => descendants.has(item.id) && (filter !== 'pending' || (item.pending ?? 0) > 0),
      ),
      sort,
    );
  }, [documents, tree, folderId, filter, sort]);
  const home = !docId;
  const [workbenchSection, setWorkbenchSection] = useState('home');
  const docById = new Map(documents.map((item) => [item.id, item]));
  const childrenOf = (parentId: string | null) =>
    tree.nodes.filter((node) => (node.parentId || null) === parentId);
  const pathFor = (nodeId: string) => {
    const names: string[] = [];
    let node = tree.nodes.find((item) => item.id === nodeId);
    while (node) {
      names.unshift(
        node.kind === 'folder' ? node.name : docById.get(node.documentId)?.title || node.documentId,
      );
      node = tree.nodes.find((item) => item.id === node?.parentId);
    }
    return names.join(' / ');
  };
  const pathForDocument = (documentId: string) => {
    const node = tree.nodes.find(
      (item): item is Extract<SpaceTreeNode, { kind: 'document' }> =>
        item.kind === 'document' && item.documentId === documentId,
    );
    return node ? pathFor(node.id) : docById.get(documentId)?.title || documentId;
  };
  const isInsideDraggedFolder = (targetId: string, sourceId: string) => {
    let node = tree.nodes.find((item) => item.id === targetId);
    while (node) {
      if (node.id === sourceId) return true;
      const parentId = node.parentId;
      node = tree.nodes.find((item) => item.id === parentId);
    }
    return false;
  };
  const commitNodeMove = async (
    nodeId: string | null,
    parentId: string | null,
    beforeNodeId: string | null = null,
  ) => {
    if (!nodeId) return;
    setBusy(true);
    setError('');
    try {
      await call('moveNode', {
        nodeId,
        parentId,
        beforeNodeId,
        baseTreeRevision: tree.treeRevision,
        operationId: requestId(),
      });
      await reloadDocs();
    } catch (e) {
      setError(errorText(e, t));
    } finally {
      setBusy(false);
      setDraggedNodeId(null);
      setDropTarget(null);
    }
  };
  const handleTreeDragStart = (event: React.DragEvent<HTMLElement>, node: SpaceTreeNode) => {
    if (busy) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', node.id);
    setDraggedNodeId(node.id);
  };
  const getDropPosition = (
    event: React.DragEvent<HTMLElement>,
    node: SpaceTreeNode,
  ): DropTarget['position'] => {
    const bounds = event.currentTarget.getBoundingClientRect(),
      ratio = (event.clientY - bounds.top) / Math.max(bounds.height, 1);
    return node.kind === 'folder' && ratio > 0.28 && ratio < 0.72
      ? 'inside'
      : ratio < 0.5
        ? 'before'
        : 'after';
  };
  const handleTreeDragOver = (event: React.DragEvent<HTMLElement>, node: SpaceTreeNode) => {
    if (
      !draggedNodeId ||
      draggedNodeId === node.id ||
      isInsideDraggedFolder(node.id, draggedNodeId)
    )
      return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    const position = getDropPosition(event, node);
    setDropTarget((current) =>
      current?.nodeId === node.id && current.position === position
        ? current
        : { nodeId: node.id, position },
    );
  };
  const handleTreeDrop = (event: React.DragEvent<HTMLElement>, node: SpaceTreeNode) => {
    event.preventDefault();
    event.stopPropagation();
    const sourceId = event.dataTransfer.getData('text/plain') || draggedNodeId;
    if (!sourceId || sourceId === node.id || isInsideDraggedFolder(node.id, sourceId)) return;
    const position = getDropPosition(event, node),
      parentId = position === 'inside' ? node.id : node.parentId || null;
    const siblings = tree.nodes.filter(
      (item) => (item.parentId || null) === parentId && item.id !== sourceId,
    );
    let beforeNodeId = null;
    if (position === 'before') beforeNodeId = node.id;
    if (position === 'after') {
      const targetIndex = siblings.findIndex((item) => item.id === node.id);
      beforeNodeId = siblings[targetIndex + 1]?.id || null;
    }
    void commitNodeMove(sourceId, parentId, beforeNodeId);
  };
  const handleRootDragOver = (event: React.DragEvent<HTMLDivElement>) => {
    if (!draggedNodeId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setDropTarget((current) => (current?.root ? current : { root: true }));
  };
  const handleRootDrop = (event: React.DragEvent<HTMLDivElement>) => {
    if (!draggedNodeId) return;
    event.preventDefault();
    event.stopPropagation();
    void commitNodeMove(event.dataTransfer.getData('text/plain') || draggedNodeId, null, null);
  };
  const openFolder = async (node: Extract<SpaceTreeNode, { kind: 'folder' }>) => {
    if (docId && !(await backToHome())) return;
    setFolderId(node.id);
    setWorkbenchSection('home');
    if (narrowWorkbench) setSidebarOpen(false);
  };
  const renderTree = (parentId: string | null, depth = 0): React.ReactElement => (
    <ul className="space-tree-list">
      {childrenOf(parentId).map((node) => {
        const doc = node.kind === 'document' ? docById.get(node.documentId) : undefined;
        if (node.kind === 'document' && !doc) return null;
        const label = node.kind === 'folder' ? node.name : doc?.title || node.documentId,
          selected = node.kind === 'document' ? doc?.id === docId : !docId && node.id === folderId;
        const over = dropTarget?.nodeId === node.id;
        return (
          <li key={node.id}>
            <div
              className={`space-tree-row${selected ? ' is-selected' : ''}${draggedNodeId === node.id ? ' is-dragging' : ''}${over ? ` is-drop-${dropTarget.position}` : ''}`}
              style={{ paddingInlineStart: 8 + depth * 18 }}
              onDragOver={(event) => handleTreeDragOver(event, node)}
              onDrop={(event) => handleTreeDrop(event, node)}
            >
              {node.kind === 'folder' ? (
                <>
                  <button
                    type="button"
                    className="space-tree-toggle"
                    aria-label={
                      expanded[node.id] ? t('tree.collapseFolder') : t('tree.expandFolder')
                    }
                    aria-expanded={Boolean(expanded[node.id])}
                    onClick={() =>
                      setExpanded((value) => ({ ...value, [node.id]: !value[node.id] }))
                    }
                  >
                    {expanded[node.id] ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </button>
                  <button
                    type="button"
                    draggable={!busy}
                    className="space-tree-label"
                    aria-label={t('tree.reorder', { label })}
                    aria-current={node.id === folderId ? 'page' : undefined}
                    onDragStart={(event) => handleTreeDragStart(event, node)}
                    onDragEnd={() => {
                      setDraggedNodeId(null);
                      setDropTarget(null);
                    }}
                    onClick={() => openFolder(node)}
                  >
                    <Folder size={14} aria-hidden="true" />
                    <span>{label}</span>
                  </button>
                  <button
                    type="button"
                    className="space-tree-action"
                    onClick={() => void createDocumentAt(node.id)}
                    aria-label={t('tree.newDocumentInFolder', { name: node.name })}
                    title={t('tree.createDocument')}
                  >
                    <Plus size={14} />
                  </button>
                  <button
                    type="button"
                    className="space-tree-action"
                    onClick={() => renameFolder(node)}
                    aria-label={t('tree.renameFolder')}
                    title={t('tree.renameFolder')}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    className="space-tree-action"
                    onClick={() => deleteFolder(node)}
                    aria-label={t('tree.deleteEmptyFolder')}
                    title={t('tree.deleteFolder')}
                  >
                    <Trash2 size={14} />
                  </button>
                </>
              ) : (
                <>
                  {depth === 0 && <span className="space-tree-toggle-spacer" aria-hidden="true" />}
                  <button
                    type="button"
                    draggable={!busy}
                    className="space-tree-label"
                    title={pathFor(node.id)}
                    aria-label={t('tree.reorder', { label })}
                    aria-current={selected ? 'page' : undefined}
                    onDragStart={(event) => handleTreeDragStart(event, node)}
                    onDragEnd={() => {
                      setDraggedNodeId(null);
                      setDropTarget(null);
                    }}
                    onClick={() => {
                      void selectDocument(doc!.id).catch((error: unknown) => {
                        setError(errorText(error, t));
                      });
                      if (narrowWorkbench) setSidebarOpen(false);
                    }}
                  >
                    <FileText size={14} aria-hidden="true" />
                    <span>{label}</span>
                    {(doc!.pending ?? 0) > 0 && <small>{doc!.pending}</small>}
                  </button>
                  <button
                    type="button"
                    className="space-tree-action"
                    onClick={() => renameDocument(doc!)}
                    aria-label={t('tree.renameDocument')}
                    title={t('tree.renameDocument')}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    className="space-tree-action"
                    onClick={() => setDeleteTarget(doc!)}
                    aria-label={t('tree.deleteDocument')}
                    title={t('tree.deleteDocument')}
                  >
                    <Trash2 size={14} />
                  </button>
                </>
              )}
            </div>
            {node.kind === 'folder' && expanded[node.id] && renderTree(node.id, depth + 1)}
          </li>
        );
      })}
    </ul>
  );
  const openDiagnostics = () => {
    setDiagnosticCopyState('');
    setDiagnosticSummary(
      JSON.stringify(
        {
          schemaVersion: 1,
          host: adapter.diagnostics?.host || 'unknown',
          version: adapter.diagnostics?.version || displayVersion,
          generatedAt: new Date().toISOString(),
          missing: [
            'host logs unavailable in this summary',
            'other processes unavailable',
            'previous page sessions unavailable',
          ],
          events: browserDiagnosticsSnapshot(),
        },
        null,
        2,
      ),
    );
  };
  const copyDiagnostics = async () => {
    if (diagnosticSummary === null) return;
    try {
      await copyTextWithFallback(diagnosticSummary, adapter.clipboard?.writeText);
      setDiagnosticCopyState('copied');
    } catch {
      setDiagnosticCopyState('failed');
    }
  };
  const versionIndicator = (
    <span className="space-build-version" title={t('build.versionTitle')}>
      {displayVersion}
    </span>
  );
  return (
    <div
      {...themeRootProps('page', {
        className: 'space-app',
        tokens: (theme ?? adapter?.theme)?.tokens,
      })}
    >
      <div
        ref={workbenchShellRef}
        className={`space-workbench-shell${narrowWorkbench ? ' is-narrow' : ''}${!sidebarOpen ? ' is-collapsed' : ''}${docId ? ' has-document' : ''}${narrowWorkbench && sidebarOpen ? ' is-sidebar-open' : ''}`}
      >
        {narrowWorkbench && sidebarOpen && (
          <button
            type="button"
            className="space-workbench-scrim"
            aria-label={t('tree.closeSidebar')}
            onClick={() => setSidebarOpen(false)}
          />
        )}
        <aside className="space-workbench-sidebar" aria-label={t('tree.workspaceNavigation')}>
          <div className="space-workbench-brand">
            <BrandLockup versionIndicator={versionIndicator} />
            <button
              type="button"
              className="space-workbench-collapse"
              aria-expanded={sidebarOpen}
              aria-label={sidebarOpen ? t('tree.collapseSidebar') : t('tree.expandSidebar')}
              title={sidebarOpen ? t('tree.collapseSidebar') : t('tree.expandSidebar')}
              onClick={() => setSidebarOpen((open) => !open)}
            >
              {sidebarOpen ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />}
            </button>
          </div>
          <nav className="space-workbench-primary" aria-label={t('tree.mainNavigation')}>
            <button
              type="button"
              title={t('tree.start')}
              className={workbenchSection === 'home' ? 'is-active' : ''}
              onClick={() => void goToSection('home')}
            >
              <Home size={16} />
              <span>{t('tree.start')}</span>
            </button>
            <button
              type="button"
              title={t('tree.pending')}
              className={workbenchSection === 'notes' ? 'is-active' : ''}
              onClick={() => void goToSection('notes', 'pending')}
            >
              <StickyNote size={16} />
              <span>{t('tree.pending')}</span>
              <i>{pendingTotal}</i>
            </button>
            <button
              type="button"
              title={t('diagnostics.title')}
              aria-label={t('diagnostics.title')}
              onClick={openDiagnostics}
            >
              <Activity size={16} aria-hidden="true" />
              <span>{t('diagnostics.title')}</span>
            </button>
            {adapter.profileBackup && (
              <button
                type="button"
                title={t('tree.backup')}
                onClick={() => setProfileBackupOpen(true)}
              >
                <DatabaseBackup size={16} aria-hidden="true" />
                <span>{t('tree.backup')}</span>
              </button>
            )}
            <button
              type="button"
              title={t('tree.recent')}
              className={workbenchSection === 'recent' ? 'is-active' : ''}
              onClick={() => void goToSection('recent', 'all', 'recent')}
            >
              <Clock3 size={16} />
              <span>{t('tree.recent')}</span>
            </button>
          </nav>
          <div
            className={`space-workbench-tree-head${dropTarget?.root ? ' is-drop-root' : ''}`}
            onDragOver={handleRootDragOver}
            onDrop={handleRootDrop}
            onDragLeave={() => setDropTarget((current) => (current?.root ? null : current))}
          >
            <button
              type="button"
              className="space-workbench-tree-title"
              onClick={() => void goToSection('home')}
            >
              <Library size={14} aria-hidden="true" />
              <span>{t('tree.space')}</span>
            </button>
            <button
              type="button"
              className="space-workbench-add"
              aria-label={t('tree.newFolder')}
              title={t('tree.newFolder')}
              onClick={createFolder}
            >
              <Plus size={15} />
            </button>
          </div>
          <div className="space-workbench-tree-scroll">{renderTree(null)}</div>
        </aside>
        <div className="space-workbench-main">
          {home ? (
            <main className="space-home" aria-labelledby="space-home-title">
              <header className="space-home-header">
                <div>
                  <p className="space-home-eyebrow">{t('home.eyebrow')}</p>
                  <h1 id="space-home-title">{t('home.start')}</h1>
                </div>
              </header>
              <div className="space-home-panel">
                <section className="space-home-quick-actions" aria-label={t('home.quickCreate')}>
                  <button
                    type="button"
                    className="space-home-action-card is-primary"
                    onClick={newDocument}
                  >
                    <span className="space-action-icon">
                      <FileText size={20} />
                      <Plus size={11} />
                    </span>
                    <span>
                      <strong>{t('home.newDocument')}</strong>
                      <small>{t('home.newDocumentDescription')}</small>
                    </span>
                    <ChevronDown size={15} className="space-action-chevron" />
                  </button>
                  <button type="button" className="space-home-action-card" onClick={createFolder}>
                    <span className="space-action-icon is-folder">
                      <Folder size={20} />
                      <Plus size={11} />
                    </span>
                    <span>
                      <strong>{t('home.newFolder')}</strong>
                      <small>{t('home.newFolderDescription')}</small>
                    </span>
                  </button>
                  {adapter.prompts && (
                    <button
                      type="button"
                      className="space-home-action-card"
                      onClick={() => setPromptTask({ kind: 'create' })}
                    >
                      <span className="space-action-icon is-agent">
                        <Sparkles size={20} />
                      </span>
                      <span>
                        <strong>{t('home.agentCreate')}</strong>
                        <small>{t('home.agentCreateDescription')}</small>
                      </span>
                    </button>
                  )}
                </section>
                <section className="space-home-content" aria-label={t('nav.documents')}>
                  <div className="space-home-section-title">
                    <h2>
                      {workbenchSection === 'notes'
                        ? t('home.sectionPending')
                        : folderId
                          ? tree.nodes.find(
                              (node): node is Extract<SpaceTreeNode, { kind: 'folder' }> =>
                                node.id === folderId && node.kind === 'folder',
                            )?.name || t('home.sectionDirectory')
                          : t('home.sectionDocuments')}
                    </h2>
                    <span>{shownDocuments.length}</span>
                    <div className="space-home-list-controls">
                      <HomeSelect<HomeFilter>
                        label={t('home.filter')}
                        value={filter}
                        onChange={setFilter}
                        options={homeFilterOptions.map((option) => ({
                          ...option,
                          label: t(option.label),
                        }))}
                      />
                      <HomeSelect<HomeSort>
                        label={t('home.sort')}
                        value={sort}
                        onChange={setSort}
                        options={homeSortOptions.map((option) => ({
                          ...option,
                          label: t(option.label),
                        }))}
                      />
                    </div>
                  </div>
                  {shownDocuments.length ? (
                    <div className="space-home-list-shell">
                      <div className="space-home-list-header space-visually-hidden">
                        <span id={homeTitleHeadingId}>{t('home.titleHeading')}</span>
                        <span id={homeUpdatedHeadingId}>{t('home.updatedHeading')}</span>
                      </div>
                      <ul className="space-home-list" role="list">
                        {shownDocuments.map((item) => {
                          const updatedAt = documentCardTime(item);
                          return (
                            <li className="space-home-list-item" key={item.id}>
                              <button
                                type="button"
                                className="space-home-card-open"
                                aria-label={t('home.openDocument', {
                                  title: pathForDocument(item.id),
                                })}
                                title={pathForDocument(item.id)}
                                onClick={() => selectDocument(item.id)}
                              >
                                <strong
                                  className="space-home-row-title"
                                  title={item.title || item.id}
                                >
                                  {item.title || item.id}
                                </strong>
                                {updatedAt && (
                                  <time
                                    className="space-home-row-meta"
                                    dateTime={new Date(item.updatedAt ?? updatedAt).toISOString()}
                                    aria-describedby={homeUpdatedHeadingId}
                                  >
                                    {updatedAt}
                                  </time>
                                )}
                              </button>
                              <button
                                type="button"
                                className="space-home-delete"
                                disabled={busy}
                                aria-label={t('nav.deleteDocumentLabel', {
                                  title: item.title || item.id,
                                })}
                                title={t('nav.deleteDocument')}
                                onClick={() => setDeleteTarget(item)}
                              >
                                <TrashIcon size={15} />
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : documents.length > 0 && filter === 'pending' ? (
                    <p className="space-document-no-results" role="status">
                      {t('home.noResults')}
                    </p>
                  ) : (
                    <div className="space-home-empty">
                      <span className="space-empty-mark" aria-hidden="true">
                        <span />
                        <span />
                        <span />
                      </span>
                      <h2>{folderId ? t('home.emptyFolderTitle') : t('home.emptyTitle')}</h2>
                      <p>
                        {folderId ? t('home.emptyFolderDescription') : t('home.emptyDescription')}
                      </p>
                      <button
                        type="button"
                        className="space-home-new"
                        disabled={busy}
                        onClick={newDocument}
                      >
                        <Plus size={16} aria-hidden="true" />
                        {t('nav.newDocument')}
                      </button>
                    </div>
                  )}
                </section>
              </div>
            </main>
          ) : (
            <>
              <SpaceDocumentView
                review={review}
                docId={docId}
                user={user}
                adapter={adapter}
                sessionId={sessionId}
                t={t}
                busy={busy}
                leading={
                  <IconButton
                    className="space-back"
                    label={t('home.back')}
                    disabled={busy || review.busy}
                    onClick={backToHome}
                  >
                    <ArrowLeft size={17} aria-hidden="true" />
                  </IconButton>
                }
              />
            </>
          )}
        </div>
      </div>
      {!home && (
        <div className="space-message" role="status" aria-live="polite">
          {review.editSaveError ? '' : review.doc ? review.message : ''}
        </div>
      )}
      <SpaceAlertDialog
        open={Boolean(error || review.error)}
        title={t('dialog.errorTitle')}
        description={error || review.error}
        closeLabel={t('dialog.close')}
        confirmLabel={t('dialog.dismiss')}
        onClose={() => {
          setError('');
          review.dismissError();
        }}
      />
      <SpaceDialog
        open={diagnosticSummary !== null}
        allowWhenBlocked
        onClose={() => setDiagnosticSummary(null)}
        labelledBy={diagnosticTitleId}
        title={t('diagnostics.title')}
        closeLabel={t('dialog.close')}
        actions={
          <>
            <button type="button" onClick={() => setDiagnosticSummary(null)}>
              {t('dialog.close')}
            </button>
            <button type="button" className="is-primary" onClick={() => void copyDiagnostics()}>
              {t('diagnostics.copy')}
            </button>
          </>
        }
      >
        <p>{t('diagnostics.description')}</p>
        <textarea
          aria-label={t('diagnostics.title')}
          readOnly
          rows={12}
          value={diagnosticSummary || ''}
          style={{ width: '100%' }}
        />
        <p role="status">{diagnosticCopyState ? t(`diagnostics.${diagnosticCopyState}`) : ''}</p>
      </SpaceDialog>
      {adapter.profileBackup && (
        <SpaceProfileBackupDialog
          adapter={adapter}
          t={t}
          open={profileBackupOpen}
          onClose={() => setProfileBackupOpen(false)}
        />
      )}
      <SpaceAgentPromptDialog
        task={promptTask}
        adapter={adapter}
        t={t}
        onClose={() => setPromptTask(null)}
      />
      <SpaceDialog
        open={Boolean(treeDialog)}
        onClose={() => setTreeDialog(null)}
        labelledBy={treeDialogTitleId}
        title={
          treeDialog?.kind === 'createFolder'
            ? t('home.treeDialog.createFolder')
            : treeDialog?.kind === 'renameFolder'
              ? t('home.treeDialog.renameFolder')
              : t('home.treeDialog.renameDocument')
        }
        closeLabel={t('dialog.close')}
        closeOnBackdrop
        className="space-tree-dialog"
        actions={
          <>
            <button type="button" disabled={busy} onClick={() => setTreeDialog(null)}>
              {t('home.cancel')}
            </button>
            <button
              type="button"
              className="is-primary"
              disabled={busy || !treeDialog?.name?.trim()}
              onClick={() => void saveTreeDialog()}
            >
              {busy ? t('home.processing') : t('home.save')}
            </button>
          </>
        }
      >
        <label className="space-tree-dialog-field" htmlFor={treeDialogNameId}>
          <span>
            {treeDialog?.kind === 'renameDocument' ? t('home.documentName') : t('home.folderName')}
          </span>
          <input
            id={treeDialogNameId}
            autoFocus
            maxLength={120}
            value={treeDialog?.name || ''}
            onChange={(event) => {
              const name = event.target.value;
              setTreeDialog((current) => {
                if (!current) return null;
                if (current.kind === 'renameDocument') return { ...current, name };
                return {
                  ...current,
                  name,
                  operationId: current.name === name ? current.operationId : requestId(),
                };
              });
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && treeDialog?.name?.trim()) {
                event.preventDefault();
                void saveTreeDialog();
              }
            }}
          />
        </label>
        {treeDialog?.kind === 'createFolder' && (
          <p className="space-tree-dialog-help">
            {t('home.createLocation', {
              path: treeDialog.parentId ? pathFor(treeDialog.parentId) : t('home.rootLocation'),
            })}
          </p>
        )}
      </SpaceDialog>
      <SpaceDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        labelledBy={deleteTitleId}
        title={t('document.deleteTitle')}
        closeLabel={t('dialog.close')}
        className="space-delete-dialog"
        actions={
          <>
            <button type="button" autoFocus disabled={busy} onClick={() => setDeleteTarget(null)}>
              {t('document.deleteCancel')}
            </button>
            <button type="button" className="is-danger" disabled={busy} onClick={deleteDocument}>
              {t('document.deleteConfirm')}
            </button>
          </>
        }
      >
        <p>
          {t('document.deleteDescription', {
            title: deleteTarget?.title || deleteTarget?.id || '',
          })}
        </p>
      </SpaceDialog>
    </div>
  );
}

export function SpaceApp({
  adapter,
  t = defaultT,
  theme,
}: {
  adapter: SpaceAdapter;
  t?: Translator;
  theme?: { tokens?: Record<string, string> };
}) {
  return (
    <ServiceGate adapter={adapter} t={t} theme={theme}>
      {(guarded) => <SpaceAppContent adapter={guarded} t={t} theme={theme} />}
    </ServiceGate>
  );
}
