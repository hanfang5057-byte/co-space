/** Conversation cards for CoSpace MCP tool calls, keyed by model-facing tool name. */
import { themeRootProps } from '../../../packages/review-ui/src/theme/index.ts';
import { NS } from '../../../packages/review-ui/src/locale.ts';
import type { SpaceAdapter } from '../../../packages/review-ui/src/SpaceApp.tsx';
import { SpaceLargeCard, clipCardText } from './large-card.tsx';
import { cardMeta, toolCardModel } from './tool-view-model.ts';
import type { ToolModel } from './tool-view-model.ts';
import './tool-views.css';
interface ToolBlock {
  argsRaw?: string;
  content?: unknown[];
  isError?: boolean;
  call?: { argsRaw?: string };
}
type Translate = (key: string, vars?: Record<string, string | number>) => string;
interface ToolViewProps {
  toolName: string;
  phase: string;
  block?: ToolBlock | null;
  t: Translate;
  adapter?: Pick<SpaceAdapter, 'navigation'>;
}

/** CoSpace tools with a dedicated conversation card; the rest use the host's row. */
export const SPACE_TOOL_NAMES = Object.freeze([
  'space_document_create',
  'space_document_read',
  'space_suggest',
  'space_suggest_batch',
  'space_suggestion_list',
  'space_comment_list',
]);

const cardProps = () => themeRootProps('inline', { className: 'space-tool-card' });
const previewLimit = 90;

/** Phase data differs: a started call carries args, a result its original call. */
function modelOf(toolName: string, phase: string, block?: ToolBlock | null) {
  if (!block) return null;
  if (phase === 'result') {
    return toolCardModel(toolName, {
      argsRaw: block.call?.argsRaw,
      content: block.content,
      isError: block.isError,
    });
  }
  return toolCardModel(toolName, { argsRaw: block.argsRaw });
}

/** The compact status strip for reads and single suggestions. */
function SmallToolCard({ model, t }: { model: ToolModel; t: Translate }) {
  const className = `space-tool-card${model.failed ? ' is-failed' : ''}`;
  const meta = cardMeta(model);
  return (
    <div {...themeRootProps('inline', { className })}>
      <div className="space-tool-head">
        <span className="space-tool-title">{t(model.titleKey)}</span>
        {model.title && (
          <span className="space-tool-target" title={model.title}>
            {model.title}
          </span>
        )}
        {model.docId && !model.title && (
          <span className="space-tool-target" title={model.docId}>
            {model.docId}
          </span>
        )}
      </div>
      {meta.length > 0 && (
        <div className="space-tool-meta">
          {meta.map(({ key, vars }) => (
            <span key={key}>{t(key, vars)}</span>
          ))}
        </div>
      )}
      {model.kind === 'suggestion' && (model.expected !== null || model.replacement !== null) && (
        <div className="space-tool-diff">
          <span className="space-tool-expected">
            {model.expected === null ? t('tool.insert') : model.expected}
          </span>
          <span className="space-tool-replacement">{model.replacement ?? ''}</span>
        </div>
      )}
    </div>
  );
}

function largeTitle(model: ToolModel, t: Translate): string {
  if (model.kind === 'suggestion-batch') return t('tool.batch.title', { count: model.count ?? 0 });
  return t(model.titleKey);
}

function largeSubtitle(model: ToolModel, t: Translate): string | null {
  if (model.kind === 'document-create') return model.title ?? t('tool.create.pending');
  if (model.kind === 'suggestion-batch') {
    const parts = [t('tool.total', { count: model.count ?? 0 })];
    if (model.version !== null && model.version !== undefined)
      parts.push(t('tool.version', { version: model.version }));
    return parts.join(' · ');
  }
  if (model.kind === 'comment-list')
    return t('tool.comments.summary', {
      count: model.count ?? 0,
      pending: model.pending ?? 0,
    });
  return null;
}

function LargeToolBody({ model, t }: { model: ToolModel; t: Translate }) {
  if (model.kind === 'document-create') {
    return model.preview ? (
      <p className="space-card-large-preview">{clipCardText(model.preview, 180)}</p>
    ) : (
      <p className="space-card-large-note">{t('tool.create.empty')}</p>
    );
  }
  if (model.kind === 'suggestion-batch') {
    const changes = (model.changes ?? []).slice(0, 3);
    if (changes.length === 0) {
      return <p className="space-card-large-note">{t('tool.batch.pending')}</p>;
    }
    const remaining = (model.changes?.length ?? 0) - changes.length;
    return (
      <>
        <ul className="space-card-large-changes">
          {changes.map((change, index) => (
            <li key={index} className="space-card-large-change">
              {change.explanation ? (
                <p className="space-card-large-why">
                  {clipCardText(change.explanation, previewLimit)}
                </p>
              ) : null}
              <div className="space-card-large-diff">
                <span className="is-removed">
                  {change.expected === null || change.expected === ''
                    ? t('tool.insert')
                    : clipCardText(change.expected, previewLimit)}
                </span>
                <span className="is-added">
                  {clipCardText(change.replacement ?? '', previewLimit)}
                </span>
              </div>
            </li>
          ))}
        </ul>
        {remaining > 0 ? (
          <p className="space-card-large-more">{t('tool.more', { count: remaining })}</p>
        ) : null}
      </>
    );
  }
  if (model.kind === 'comment-list') {
    const quotes = (model.quotes ?? []).slice(0, 2);
    if (quotes.length === 0) {
      return <p className="space-card-large-note">{t('tool.comments.empty')}</p>;
    }
    const remaining = (model.count ?? 0) - quotes.length;
    return (
      <>
        <ul className="space-card-large-comments">
          {quotes.map((comment, index) => (
            <li key={index} className="space-card-large-comment">
              {comment.quote ? (
                <blockquote>{clipCardText(comment.quote, previewLimit)}</blockquote>
              ) : null}
              {comment.body ? <p>{clipCardText(comment.body, previewLimit)}</p> : null}
            </li>
          ))}
        </ul>
        {remaining > 0 ? (
          <p className="space-card-large-more">{t('tool.more', { count: remaining })}</p>
        ) : null}
      </>
    );
  }
  return null;
}

/** The larger event card for document creation, batches and comment lists. */
function LargeToolCard({
  model,
  phase,
  t,
  openDocument,
}: {
  model: ToolModel;
  phase: string;
  t: Translate;
  openDocument: (docId: string | null) => void;
}) {
  const docId = model.docId ?? null;
  const actions =
    phase === 'result' && docId
      ? [
          {
            key: 'open',
            label: t('tool.open'),
            primary: true,
            onClick: () => {
              openDocument(docId);
            },
          },
        ]
      : [];
  return (
    <SpaceLargeCard
      title={largeTitle(model, t)}
      subtitle={largeSubtitle(model, t)}
      actions={actions}
    >
      <LargeToolBody model={model} t={t} />
    </SpaceLargeCard>
  );
}

/**
 * One compact tool-call card; unreadable payloads keep a plain row so the
 * conversation never loses the call.
 * @param {object} props - slot owner props, call data and the bound translator.
 * @returns {React.ReactElement} the card.
 */
export function SpaceToolCard({ toolName, phase, block, t, adapter }: ToolViewProps) {
  const model = modelOf(toolName, phase, block);
  if (!model) {
    return (
      <div {...cardProps()}>
        <span className="space-tool-title">{toolName}</span>
      </div>
    );
  }
  const openDocument = (docId: string | null) => {
    if (!docId) return;
    try {
      void Promise.resolve(adapter?.navigation?.openDocument?.(docId)).catch(() => {});
    } catch {
      /* Host navigation is best effort. */
    }
  };
  if (model.size === 'large' && !model.failed) {
    return <LargeToolCard model={model} phase={phase} t={t} openDocument={openDocument} />;
  }
  return <SmallToolCard model={model} t={t} />;
}

/**
 * Replace the generic row for each CoSpace tool with its card.
 * @param {object} ctx - client plugin context with slots.
 * @param {object} [adapter] - host adapter supplying document navigation.
 */
export function registerSpaceToolViews(
  ctx: {
    slots: {
      inject(name: string, callback: () => unknown): unknown;
      register(
        options: Record<string, unknown>,
        component: React.ComponentType<ToolViewProps>,
      ): unknown;
    };
  },
  adapter?: Pick<SpaceAdapter, 'navigation'>,
): void {
  for (const key of SPACE_TOOL_NAMES) {
    ctx.slots.inject('tool.call.toolview', () =>
      ctx.slots.register(
        {
          name: 'tool.call.toolview',
          key,
          locale: NS,
          inject: () => ({ adapter }),
        },
        SpaceToolCard,
      ),
    );
  }
}
