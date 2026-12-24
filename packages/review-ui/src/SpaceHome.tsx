import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, FileText, Folder, Plus, Sparkles } from 'lucide-react';
import type { ReviewDocument } from '@cospace/adapter-contract';
import type { Translator } from './locale.ts';
import { TrashIcon } from './ReviewControls.tsx';

interface HomeOption<Value extends string = string> {
  value: Value;
  label: string;
}

export type HomeFilter = 'all' | 'pending';

export type HomeSort = 'recent' | 'title';

const homeFilterOptions: HomeOption<HomeFilter>[] = [
  { value: 'all', label: 'home.filter.all' },
  { value: 'pending', label: 'home.filter.pending' },
];

const homeSortOptions: HomeOption<HomeSort>[] = [
  { value: 'recent', label: 'home.sort.recent' },
  { value: 'title', label: 'home.sort.title' },
];

export interface HomeDocument {
  id: string;
  title?: string;
  pending?: number;
  updatedAt?: string | null;
}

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

/** The workbench start page and its filtered document list. */
export function SpaceHome({
  t,
  sectionTitle,
  documents: shownDocuments,
  hasDocuments,
  inFolder,
  filter,
  sort,
  busy,
  pathForDocument,
  onFilterChange,
  onSortChange,
  onNewDocument,
  onCreateFolder,
  onAgentCreate,
  onSampleOpen,
  onSelectDocument,
  onDeleteDocument,
}: {
  t: Translator;
  sectionTitle: string;
  documents: HomeDocument[];
  hasDocuments: boolean;
  inFolder: boolean;
  filter: HomeFilter;
  sort: HomeSort;
  busy: boolean;
  pathForDocument: (id: string) => string;
  onFilterChange: (value: HomeFilter) => void;
  onSortChange: (value: HomeSort) => void;
  onNewDocument: () => void;
  onCreateFolder: () => void;
  onAgentCreate?: () => void;
  onSampleOpen?: () => void;
  onSelectDocument: (id: string) => void;
  onDeleteDocument: (document: HomeDocument) => void;
}) {
  const homeTitleHeadingId = useId();
  const homeUpdatedHeadingId = useId();
  return (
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
            onClick={onNewDocument}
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
          <button type="button" className="space-home-action-card" onClick={onCreateFolder}>
            <span className="space-action-icon is-folder">
              <Folder size={20} />
              <Plus size={11} />
            </span>
            <span>
              <strong>{t('home.newFolder')}</strong>
              <small>{t('home.newFolderDescription')}</small>
            </span>
          </button>
          {onAgentCreate && (
            <button type="button" className="space-home-action-card" onClick={onAgentCreate}>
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
            <h2>{sectionTitle}</h2>
            <span>{shownDocuments.length}</span>
            <div className="space-home-list-controls">
              <HomeSelect<HomeFilter>
                label={t('home.filter')}
                value={filter}
                onChange={onFilterChange}
                options={homeFilterOptions.map((option) => ({
                  ...option,
                  label: t(option.label),
                }))}
              />
              <HomeSelect<HomeSort>
                label={t('home.sort')}
                value={sort}
                onChange={onSortChange}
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
                        onClick={() => onSelectDocument(item.id)}
                      >
                        <strong className="space-home-row-title" title={item.title || item.id}>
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
                        onClick={() => onDeleteDocument(item)}
                      >
                        <TrashIcon size={15} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : hasDocuments && filter === 'pending' ? (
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
              <h2>{inFolder ? t('home.emptyFolderTitle') : t('home.emptyTitle')}</h2>
              <p>{inFolder ? t('home.emptyFolderDescription') : t('home.emptyDescription')}</p>
              <button
                type="button"
                className="space-home-new"
                disabled={busy}
                onClick={onNewDocument}
              >
                <Plus size={16} aria-hidden="true" />
                {t('nav.newDocument')}
              </button>
              {onSampleOpen && (
                <div className="space-home-sample">
                  <div>
                    <strong>{t('home.sampleTitle')}</strong>
                    <p>{t('home.sampleDescription')}</p>
                  </div>
                  <button
                    type="button"
                    className="space-home-sample-action"
                    data-sample-open
                    disabled={busy}
                    onClick={onSampleOpen}
                  >
                    {t('home.sampleAction')}
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
