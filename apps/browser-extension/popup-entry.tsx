import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Copy, Link2 } from 'lucide-react';
import { ConflictPage } from './conflict-page.tsx';
import { BRIDGE_PROTOCOL_MAX_SUPPORTED, BRIDGE_PROTOCOL_MIN_SUPPORTED } from './version.ts';
import type { ReviewDocumentSummary } from '../../packages/adapter-contract/src/index.ts';
import { translateExtension } from './i18n.ts';
import { compareCompanionVersions } from './companion-version.ts';
// The brand master is vector: the popup draws it directly so the mark stays
// sharp at any device pixel ratio instead of being upscaled from a 32 px PNG.
import brandIcon from '../../assets/cospace-icon.svg';
import './ui.css';

type BridgeStatus = 'checking' | 'online' | 'offline' | 'attention';

interface Envelope {
  ok?: boolean;
  result?: unknown;
  code?: string;
}

interface McpRuntimeStatus {
  companionVersion: string;
  latestVersion?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const extensionId = chrome.runtime.id;
const t = translateExtension;
let iconUpdate = 0;
const agentPrompt = (updateRequired: boolean) =>
  t(updateRequired ? 'popup.prompt.updateText' : 'popup.prompt.text', { extensionId });

function parseMcpRuntimes(value: unknown): McpRuntimeStatus[] {
  if (!isRecord(value) || value.ok !== true || !isRecord(value.result)) return [];
  const runtimes = value.result.mcpRuntimes;
  if (!Array.isArray(runtimes)) return [];
  return runtimes.flatMap((item): McpRuntimeStatus[] => {
    if (!isRecord(item) || typeof item.companionVersion !== 'string') return [];
    return [
      {
        companionVersion: item.companionVersion,
        ...(typeof item.latestVersion === 'string' ? { latestVersion: item.latestVersion } : {}),
      },
    ];
  });
}

/** Status dot radius as a fraction of the icon size. */
const TRAFFIC_DOT_SCALE = 0.19;

/** Status dot inner (coloured) radius as a fraction of the dot radius. */
const TRAFFIC_DOT_CORE = 0.62;

/** Draw the bridge status onto the action icon, without blocking the caller. */
function setTrafficIcon(status: BridgeStatus): void {
  void updateTrafficIcon(status);
}

/**
 * Repaint the toolbar icon for the current bridge status.
 *
 * Chrome uses the 16 px representation on standard displays and 32 px on
 * HiDPI ones, so both are drawn from their own raster at 1:1 and handed over
 * together. Resampling one bitmap into the other is what previously left the
 * toolbar mark soft, so each size is composited separately.
 */
async function updateTrafficIcon(status: BridgeStatus): Promise<void> {
  const color =
    status === 'online'
      ? '#21845a'
      : status === 'checking' || status === 'attention'
        ? '#cc8a12'
        : '#c74640';
  const update = ++iconUpdate;
  const sizes = [16, 32] as const;
  try {
    const images = await Promise.all(sizes.map((size) => loadActionIcon(size)));
    if (update !== iconUpdate) return;
    const imageData: Record<number, ImageData> = {};
    for (const [index, size] of sizes.entries()) {
      const image = images[index];
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const context = canvas.getContext('2d');
      if (!image || !context) continue;
      context.drawImage(image, 0, 0, size, size);
      const radius = size * TRAFFIC_DOT_SCALE;
      const center = size - radius;
      context.beginPath();
      context.arc(center, center, radius, 0, Math.PI * 2);
      context.fillStyle = '#fff';
      context.fill();
      context.beginPath();
      context.arc(center, center, radius * TRAFFIC_DOT_CORE, 0, Math.PI * 2);
      context.fillStyle = color;
      context.fill();
      imageData[size] = context.getImageData(0, 0, size, size);
    }
    await chrome.action.setIcon({ imageData });
  } catch {
    // The action icon is decoration: never let it break the popup.
  }
}

/** Load one generated action icon at its native size. */
async function loadActionIcon(size: number): Promise<HTMLImageElement> {
  const image = new Image();
  image.src = chrome.runtime.getURL(`icons/icon${size}.png`);
  await image.decode();
  return image;
}

function formatDate(value: unknown): string {
  if (typeof value !== 'string') return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const daysAgo = Math.round((today - day) / 86_400_000);
  if (daysAgo === 0) return t('popup.recent.today');
  if (daysAgo === 1) return t('popup.recent.yesterday');
  return new Intl.DateTimeFormat(t('formatLocale'), { month: 'numeric', day: 'numeric' }).format(
    date,
  );
}

async function readDocuments(): Promise<ReviewDocumentSummary[]> {
  const raw: unknown = await chrome.runtime.sendMessage({
    type: 'review-api',
    method: 'getDocumentSummaries',
  });
  const response: Envelope = isRecord(raw) ? raw : {};
  if (response.ok !== true || !Array.isArray(response.result)) return [];
  const documents = response.result.filter(
    (item): item is ReviewDocumentSummary =>
      isRecord(item) &&
      typeof item.id === 'string' &&
      typeof item.title === 'string' &&
      typeof item.version === 'number',
  );
  return documents
    .toSorted(
      (a, b) =>
        Date.parse(b.updatedAt ?? b.createdAt ?? '') - Date.parse(a.updatedAt ?? a.createdAt ?? ''),
    )
    .slice(0, 5);
}

function PopupApp() {
  const [bridge, setBridge] = useState<BridgeStatus>('checking');
  const [bridgeDetail, setBridgeDetail] = useState(t('popup.bridge.checking'));
  const [hostVersion, setHostVersion] = useState<string | null>(null);
  const [mcpRuntimes, setMcpRuntimes] = useState<McpRuntimeStatus[]>([]);
  const [documents, setDocuments] = useState<ReviewDocumentSummary[]>([]);
  const [documentsLoaded, setDocumentsLoaded] = useState(false);
  const [documentsError, setDocumentsError] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');
  const [conflict, setConflict] = useState(false);

  async function checkBridge() {
    setBridge('checking');
    setBridgeDetail(t('popup.bridge.checking'));
    setTrafficIcon('checking');
    setHostVersion(null);
    try {
      const raw: unknown = await chrome.runtime.sendMessage({ type: 'bridge-ping' });
      const response: Envelope = isRecord(raw) ? raw : {};
      if (response.ok === true && isRecord(response.result)) {
        const result = response.result;
        const protocol = result.negotiatedProtocolVersion;
        if (
          typeof result.companionVersion === 'string' &&
          typeof protocol === 'number' &&
          protocol >= BRIDGE_PROTOCOL_MIN_SUPPORTED &&
          protocol <= BRIDGE_PROTOCOL_MAX_SUPPORTED
        ) {
          setHostVersion(result.companionVersion);
          setConflict(false);
          setBridge('online');
          setBridgeDetail(t('popup.bridge.companionVersion', { version: result.companionVersion }));
          setTrafficIcon('online');
          await refreshMcpRuntimes();
          return;
        }
        setHostVersion(null);
        setBridge('attention');
        setBridgeDetail(t('popup.bridge.incompatible'));
        setTrafficIcon('attention');
        return;
      }
      if (response.code === 'BRIDGE_IN_USE') {
        setConflict(true);
        setBridge('offline');
        return;
      }
      if (
        response.code === 'UPDATE_EXTENSION' ||
        response.code === 'UPDATE_COMPANION' ||
        response.code === 'BRIDGE_PROTOCOL_MISMATCH'
      ) {
        setBridge('attention');
        setBridgeDetail(t('popup.bridge.extensionMismatch'));
        setTrafficIcon('attention');
        return;
      }
      setBridge('offline');
      setBridgeDetail(t('popup.bridge.disconnected'));
      setTrafficIcon('offline');
    } catch {
      setBridge('offline');
      setBridgeDetail(t('popup.bridge.unreachable'));
      setTrafficIcon('offline');
    }
  }

  async function refreshMcpRuntimes(): Promise<void> {
    try {
      const raw: unknown = await chrome.runtime.sendMessage({ type: 'mcp-status-query' });
      setMcpRuntimes(parseMcpRuntimes(raw));
    } catch {
      setMcpRuntimes([]);
    }
  }

  useEffect(() => {
    void checkBridge();
    void refreshMcpRuntimes();
    const onRuntimeMessage = (raw: unknown) => {
      if (isRecord(raw) && raw.type === 'bridge-state' && raw.inUse === true) setConflict(true);
      if (
        isRecord(raw) &&
        raw.type === 'bridge-state' &&
        raw.connected === false &&
        raw.inUse !== true
      )
        setBridge('offline');
      if (isRecord(raw) && raw.type === 'mcp-status-changed')
        setMcpRuntimes(parseMcpRuntimes({ ok: true, result: raw }));
    };
    chrome.runtime.onMessage.addListener(onRuntimeMessage);
    return () => chrome.runtime.onMessage.removeListener(onRuntimeMessage);
  }, []);

  useEffect(() => {
    if (bridge !== 'online') return;
    void readDocuments()
      .then((nextDocuments) => {
        setDocuments(nextDocuments);
        setDocumentsError(false);
      })
      .catch(() => setDocumentsError(true))
      .finally(() => setDocumentsLoaded(true));
  }, [bridge]);

  async function copyText(text: string, successMessage: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus(successMessage);
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      const copied = document.execCommand('copy');
      area.remove();
      setCopyStatus(copied ? successMessage : t('popup.copy.failed'));
    }
  }

  async function copyAgentPrompt() {
    await copyText(
      agentPrompt(updateRequired),
      t(updateRequired ? 'popup.copy.updatePromptCopied' : 'popup.copy.promptCopied'),
    );
  }

  function openDocument(id: string) {
    void chrome.tabs.create({
      url: chrome.runtime.getURL(`review.html?id=${encodeURIComponent(id)}`),
    });
  }

  const recommendedVersion = mcpRuntimes.find((runtime) => runtime.latestVersion)?.latestVersion;
  const mcpVersions = [...new Set(mcpRuntimes.map((runtime) => runtime.companionVersion))];
  const versionMismatch =
    hostVersion !== null && mcpVersions.some((version) => version !== hostVersion);
  const versionBehind = Boolean(
    recommendedVersion &&
    [hostVersion, ...mcpVersions].some(
      (version) =>
        version !== null &&
        version !== undefined &&
        compareCompanionVersions(version, recommendedVersion) === -1,
    ),
  );
  const updateRequired = bridge === 'attention' || versionMismatch || versionBehind;
  const bridgeUnavailable = bridge === 'offline' || bridge === 'attention';
  const mcpVersionLabel = mcpVersions.join(', ');
  const companionStatusMessage =
    bridge === 'attention'
      ? t('popup.bridge.status.incompatible')
      : bridge === 'offline' && !mcpVersions.length
        ? t('popup.bridge.status.notConnected')
        : versionBehind && recommendedVersion
          ? t('popup.bridge.status.updateAvailable', { version: recommendedVersion })
          : versionMismatch
            ? t('popup.bridge.status.versionMismatch', {
                hostVersion: hostVersion ?? '',
                mcpVersion: mcpVersionLabel,
              })
            : hostVersion && !mcpVersions.length
              ? t('popup.bridge.status.waitingForAssistant', { version: hostVersion })
              : hostVersion && mcpVersionLabel && recommendedVersion
                ? t('popup.bridge.status.upToDate', {
                    hostVersion,
                    mcpVersion: mcpVersionLabel,
                  })
                : hostVersion && mcpVersionLabel
                  ? t('popup.bridge.status.connectedNoLatest', {
                      hostVersion,
                      mcpVersion: mcpVersionLabel,
                    })
                  : t('popup.bridge.status.notConnected');

  if (conflict)
    return <ConflictPage onRetry={() => void checkBridge()} checking={bridge === 'checking'} />;
  return (
    <main className="extension-popup" aria-labelledby="popup-title">
      <header className="popup-header">
        {settingsOpen ? (
          <button
            className="back-button"
            type="button"
            aria-label={t('popup.settings.back')}
            onClick={() => setSettingsOpen(false)}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="m12.5 4.5-5.5 5.5 5.5 5.5" />
            </svg>
          </button>
        ) : (
          <img className="brand-logo" src={brandIcon} alt="" aria-hidden="true" />
        )}
        <div className="brand-copy">
          <p className="eyebrow">COSPACE</p>
          <h1 id="popup-title">
            {settingsOpen ? t('popup.agentSettingsTitle') : t('popup.workspaceTitle')}
          </h1>
        </div>
        {!settingsOpen && bridge === 'online' && (
          <button
            className="connect-agent-button"
            type="button"
            aria-label={t('popup.settings.connectAgentLabel')}
            onClick={() => setSettingsOpen(true)}
          >
            <Link2 size={15} strokeWidth={1.9} aria-hidden="true" />
            <span>
              {t(updateRequired ? 'popup.settings.updateAssistant' : 'popup.settings.connectAgent')}
            </span>
          </button>
        )}
        {!settingsOpen && bridgeUnavailable && (
          <div
            className={`header-bridge-status ${bridge}`}
            title={bridgeDetail}
            aria-label={bridgeDetail}
            aria-live="polite"
          >
            <span className={`signal-light ${bridge}`} aria-hidden="true" />
            <span>
              {bridge === 'attention' ? t('popup.bridge.needsUpdate') : t('popup.bridge.offline')}
            </span>
            <button type="button" onClick={() => setSettingsOpen(true)}>
              {t(
                updateRequired ? 'popup.settings.updateAssistant' : 'popup.settings.setupAssistant',
              )}
            </button>
          </div>
        )}
      </header>

      {settingsOpen ? (
        <section className="settings-screen" aria-label={t('popup.settings.label')}>
          <section className="companion-version-status" aria-live="polite">
            <span>{companionStatusMessage}</span>
          </section>
          <h2 className="settings-prompt-title">
            {t(updateRequired ? 'popup.settings.updatePromptTitle' : 'popup.settings.promptTitle')}
          </h2>
          <p className="settings-prompt-description">
            {t(
              updateRequired
                ? 'popup.settings.updatePromptDescription'
                : 'popup.settings.promptDescription',
            )}
          </p>
          <textarea
            className="agent-prompt"
            aria-label={t('popup.settings.promptLabel')}
            readOnly
            spellCheck={false}
            value={agentPrompt(updateRequired)}
          />
          <button
            className="copy-prompt-button"
            type="button"
            onClick={() => void copyAgentPrompt()}
          >
            <Copy size={16} strokeWidth={1.8} aria-hidden="true" />
            {t(updateRequired ? 'popup.settings.copyUpdatePrompt' : 'popup.settings.copyPrompt')}
          </button>
          <p className="action-status" role="status" aria-live="polite">
            {copyStatus || t('popup.settings.promptContents')}
          </p>
        </section>
      ) : bridge !== 'online' ? (
        <section className="empty-state" role="status">
          <strong>{t('popup.gate.title')}</strong>
          <span>
            {t(bridge === 'checking' ? 'popup.bridge.checking' : 'popup.gate.description')}
          </span>
          {bridge !== 'checking' && (
            <button className="primary-button" type="button" onClick={() => setSettingsOpen(true)}>
              {t(
                updateRequired ? 'popup.settings.updateAssistant' : 'popup.settings.setupAssistant',
              )}
            </button>
          )}
        </section>
      ) : (
        <>
          <section className="recent-section" aria-labelledby="recent-title">
            <div className="section-heading">
              <div>
                <p className="section-kicker">{t('popup.recent.eyebrow')}</p>
                <h2 id="recent-title">{t('popup.recent.title')}</h2>
              </div>
              <span className="document-count">
                {documentsLoaded
                  ? t(documents.length === 1 ? 'popup.recent.countOne' : 'popup.recent.countMany', {
                      count: documents.length,
                    })
                  : t('popup.recent.loading')}
              </span>
            </div>

            {!documentsLoaded && (
              <p className="empty-state" role="status">
                {t('popup.recent.loading')}
              </p>
            )}
            {documentsLoaded && documentsError && (
              <p className="empty-state" role="status">
                {t('popup.recent.loadError')}
              </p>
            )}
            {documentsLoaded && !documentsError && documents.length === 0 && (
              <div className="empty-state">
                <span className="empty-mark" aria-hidden="true">
                  <svg viewBox="0 0 24 24">
                    <path d="M6.5 3.8h7l4 4v12.4h-11V3.8Z" />
                    <path d="M13.5 3.8v4.5H18M9 12h6m-6 3h6" />
                  </svg>
                </span>
                <strong>{t('popup.recent.emptyTitle')}</strong>
                <span>{t('popup.recent.emptyDescription')}</span>
              </div>
            )}

            <ul className="document-list" aria-label={t('popup.recent.listLabel')}>
              {documents.map((item) => {
                const pendingCount = item.pending ?? 0;
                const date = formatDate(item.updatedAt ?? item.createdAt);
                return (
                  <li key={item.id}>
                    <button
                      className="document-row"
                      type="button"
                      onClick={() => openDocument(item.id)}
                    >
                      <span className="document-mark" aria-hidden="true">
                        <svg viewBox="0 0 20 20">
                          <path d="M5 2.8h6.7L15 6.2v11H5V2.8Z" />
                          <path d="M11.5 2.8v3.7H15M7.5 10h5m-5 3h5" />
                        </svg>
                      </span>
                      <span className="document-copy">
                        <strong>{item.title || t('popup.recent.untitled')}</strong>
                        <span className="document-meta">
                          <span className={`review-state ${pendingCount > 0 ? 'pending' : ''}`}>
                            {pendingCount > 0
                              ? t(
                                  pendingCount === 1
                                    ? 'popup.recent.pendingOne'
                                    : 'popup.recent.pendingMany',
                                  { count: pendingCount },
                                )
                              : t('popup.recent.noPending')}
                          </span>
                          {date && <span className="document-date">{date}</span>}
                        </span>
                      </span>
                      <svg className="row-arrow" viewBox="0 0 20 20" aria-hidden="true">
                        <path d="m7.5 4.5 5.5 5.5-5.5 5.5" />
                      </svg>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          <button
            className="primary-button"
            type="button"
            onClick={() => void chrome.tabs.create({ url: chrome.runtime.getURL('review.html') })}
          >
            {t('popup.workspace.open')}
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="M5 15 15 5M6 5h9v9" />
            </svg>
          </button>
          <footer className="popup-footer">
            <span className="privacy-mark" aria-hidden="true">
              <svg viewBox="0 0 16 16">
                <rect x="3" y="7" width="10" height="7" rx="1.5" />
                <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
              </svg>
            </span>
            <span>{t('popup.privacy.localOnly')}</span>
          </footer>
        </>
      )}
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing popup root element');
document.documentElement.lang = t('htmlLang');
document.title = t('name');
createRoot(root).render(<PopupApp />);
