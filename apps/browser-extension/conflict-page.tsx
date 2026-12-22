import { translateExtension as t } from './i18n.ts';
// Vector master, so the logo stays sharp on HiDPI displays instead of being
// upscaled from the 32 px PNG raster.
import brandIcon from '../../assets/cospace-icon.svg';

/** Explain why this browser cannot currently use the workspace. */
export function ConflictPage({ onRetry, checking }: { onRetry: () => void; checking: boolean }) {
  return (
    <main className="extension-popup conflict-page" aria-labelledby="conflict-title">
      <header className="popup-header conflict-header">
        <img className="conflict-logo" src={brandIcon} alt="" />
        <div className="brand-copy">
          <p className="eyebrow">COSPACE</p>
          <p className="conflict-brand">{t('popup.workspaceTitle')}</p>
        </div>
      </header>
      <section className="conflict-content" aria-labelledby="conflict-title">
        <svg className="conflict-illustration" viewBox="0 0 80 64" aria-hidden="true">
          <rect
            x="10"
            y="8"
            width="48"
            height="36"
            rx="7"
            fill="var(--popup-blue-soft)"
            stroke="var(--popup-border)"
          />
          <path d="M10 20h48" stroke="var(--popup-border)" />
          <circle cx="17" cy="14" r="1.5" fill="var(--popup-muted)" />
          <circle cx="22" cy="14" r="1.5" fill="var(--popup-muted)" />
          <rect
            x="24"
            y="21"
            width="46"
            height="35"
            rx="7"
            fill="var(--popup-surface)"
            stroke="var(--popup-blue)"
            strokeWidth="1.5"
          />
          <path d="M25 32h44" stroke="var(--popup-border)" strokeWidth="1.2" />
          <circle cx="31" cy="27" r="1.5" fill="var(--popup-blue)" />
          <circle cx="36" cy="27" r="1.5" fill="var(--popup-muted)" />
          <rect x="49" y="39" width="15" height="15" rx="7.5" fill="var(--popup-blue)" />
          <path
            d="M53.5 46.5h6"
            stroke="var(--popup-on-accent)"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
        <h1 id="conflict-title">{t('popup.conflict.title')}</h1>
        <p className="conflict-description">
          {t('popup.conflict.description')}
          <br />
          {t('popup.conflict.instruction')}
        </p>
        <ol className="conflict-steps">
          <li>
            <span>01</span>
            {t('popup.conflict.stepOne')}
          </li>
          <li>
            <span>02</span>
            {t('popup.conflict.stepTwo')}
          </li>
        </ol>
        <button
          className="primary-button conflict-retry"
          type="button"
          onClick={onRetry}
          disabled={checking}
        >
          {t(checking ? 'popup.conflict.checking' : 'popup.conflict.retry')}
        </button>
        <p className="conflict-privacy">{t('popup.conflict.privacy')}</p>
      </section>
    </main>
  );
}
