/** Shared large card shell for review decisions and document events. */
import type { ReactElement, ReactNode } from 'react';
import { brandIcon } from '../../../packages/brand/brand.ts';
import { themeRootProps } from '../../../packages/review-ui/src/theme/index.ts';
import './tool-views.css';

/** One footer button on a large card. */
export interface LargeCardAction {
  key: string;
  label: string;
  primary?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

/** Collapse card copy to one line and bound it for a card body. */
export function clipCardText(value: unknown, limit = 90): string {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * Render the large card used by review decisions, document creation, batch
 * suggestions and comment lists. The shell owns the brand mark, heading,
 * footer actions and status/error lines; callers own the body.
 */
export function SpaceLargeCard({
  title,
  summary,
  subtitle,
  note,
  error,
  actions = [],
  children,
}: {
  title: string;
  summary?: ReactNode;
  subtitle?: string | null;
  note?: ReactNode;
  error?: string | null;
  actions?: LargeCardAction[];
  children?: ReactNode;
}): ReactElement {
  return (
    <div {...themeRootProps('inline', { className: 'space-card-large' })}>
      <header className="space-card-large-head">
        <img className="space-card-large-logo" src={brandIcon} alt="" aria-hidden="true" />
        <div className="space-card-large-heading">
          {summary !== undefined ? (
            <div className="space-card-large-summary">{summary}</div>
          ) : (
            <strong className="space-card-large-title" title={title}>
              {title}
            </strong>
          )}
          {subtitle ? <span className="space-card-large-subtitle">{subtitle}</span> : null}
        </div>
      </header>
      {note ? <p className="space-card-large-note">{note}</p> : null}
      {children}
      {error ? (
        <span className="space-card-large-error" role="alert">
          {error}
        </span>
      ) : null}
      {actions.length > 0 ? (
        <footer className="space-card-large-foot">
          {actions.map((action) => (
            <button
              key={action.key}
              type="button"
              className={action.primary ? 'space-card-large-primary' : 'space-card-large-secondary'}
              disabled={action.disabled}
              onClick={() => {
                action.onClick();
              }}
            >
              {action.label}
            </button>
          ))}
        </footer>
      ) : null}
    </div>
  );
}
