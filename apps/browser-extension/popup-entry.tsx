import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Copy, Link2 } from 'lucide-react';
import {
  BRIDGE_PROTOCOL_MAX_SUPPORTED,
  BRIDGE_PROTOCOL_MIN_SUPPORTED,
  MCP_COMPANION_PACKAGE_NAME,
} from './version.ts';
import type { ReviewDocumentSummary } from '../../packages/adapter-contract/src/index.ts';
import './ui.css';

type BridgeStatus = 'checking' | 'online' | 'offline' | 'attention';

interface Envelope {
  ok?: boolean;
  result?: unknown;
  code?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const extensionId = chrome.runtime.id;
let iconUpdate = 0;
const agentPrompt = `请为我配置 CoSpace。\n\n1. 使用 Node.js 22.22.2 或更新版本，运行：npx --prefer-online -y ${MCP_COMPANION_PACKAGE_NAME} install-host ${extensionId}\n2. 将以下 MCP server 配置合并到当前 Agent 配置，保留其他配置：\n${JSON.stringify({ mcpServers: { cospace: { command: 'npx', args: ['--prefer-online', '-y', MCP_COMPANION_PACKAGE_NAME, 'mcp'] } } }, null, 2)}\n3. 如果使用 WorkBuddy，运行 npx --prefer-online -y ${MCP_COMPANION_PACKAGE_NAME} install-skill --agent workbuddy。其他 Agent 可复制 CoSpace skill，并按本地 skill 规则安装。\n4. 重启 Agent。更新 Companion 后重跑 install-host；更新 skill 后，WorkBuddy 重跑 install-skill，其他 Agent 重新复制新版 skill。`;

function setTrafficIcon(status: BridgeStatus): void {
  const color =
    status === 'online'
      ? '#21845a'
      : status === 'checking' || status === 'attention'
        ? '#cc8a12'
        : '#c74640';
  const update = ++iconUpdate;
  const icon = new Image();
  icon.onload = () => {
    if (update !== iconUpdate) return;
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 32;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.drawImage(icon, 0, 0, 32, 32);
    context.beginPath();
    context.arc(25, 25, 7, 0, Math.PI * 2);
    context.fillStyle = '#fff';
    context.fill();
    context.beginPath();
    context.arc(25, 25, 4.5, 0, Math.PI * 2);
    context.fillStyle = color;
    context.fill();
    void chrome.action.setIcon({ imageData: context.getImageData(0, 0, 32, 32) }).catch(() => {});
  };
  icon.src = chrome.runtime.getURL('icons/icon32.png');
}

function formatDate(value: unknown): string {
  if (typeof value !== 'string') return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const daysAgo = Math.round((today - day) / 86_400_000);
  if (daysAgo === 0) return '今天';
  if (daysAgo === 1) return '昨天';
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(date);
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
  const [bridgeDetail, setBridgeDetail] = useState('正在检查本机连接');
  const [documents, setDocuments] = useState<ReviewDocumentSummary[]>([]);
  const [documentsLoaded, setDocumentsLoaded] = useState(false);
  const [documentsError, setDocumentsError] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState('');

  async function checkBridge() {
    setBridge('checking');
    setBridgeDetail('正在检查本机连接');
    setTrafficIcon('checking');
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
          setBridge('online');
          setBridgeDetail(`Companion ${result.companionVersion}`);
          setTrafficIcon('online');
          return;
        }
        setBridge('attention');
        setBridgeDetail('桥接版本不兼容，请更新 Companion');
        setTrafficIcon('attention');
        return;
      }
      if (
        response.code === 'UPDATE_EXTENSION' ||
        response.code === 'UPDATE_COMPANION' ||
        response.code === 'BRIDGE_PROTOCOL_MISMATCH'
      ) {
        setBridge('attention');
        setBridgeDetail('扩展与 Companion 版本不兼容');
        setTrafficIcon('attention');
        return;
      }
      setBridge('offline');
      setBridgeDetail('本机 Companion 未连接');
      setTrafficIcon('offline');
    } catch {
      setBridge('offline');
      setBridgeDetail('无法连接本机桥接');
      setTrafficIcon('offline');
    }
  }

  useEffect(() => {
    void checkBridge();
    void readDocuments()
      .then((nextDocuments) => setDocuments(nextDocuments))
      .catch(() => setDocumentsError(true))
      .finally(() => setDocumentsLoaded(true));
  }, []);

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
      setCopyStatus(copied ? successMessage : '复制失败，请重试');
    }
  }

  async function copyAgentPrompt() {
    await copyText(agentPrompt, '安装提示已复制');
  }

  async function copyAgentSkill() {
    try {
      const response = await fetch(chrome.runtime.getURL('skills/cospace-review/SKILL.md'));
      if (!response.ok) throw new Error('Skill unavailable');
      await copyText(await response.text(), 'CoSpace skill 已复制');
    } catch {
      setCopyStatus('无法读取 CoSpace skill，请重新构建扩展');
    }
  }

  function openDocument(id: string) {
    void chrome.tabs.create({
      url: chrome.runtime.getURL(`review.html?id=${encodeURIComponent(id)}`),
    });
  }

  const bridgeUnavailable = bridge === 'offline' || bridge === 'attention';

  return (
    <main className="extension-popup" aria-labelledby="popup-title">
      <header className="popup-header">
        {settingsOpen ? (
          <button
            className="back-button"
            type="button"
            aria-label="返回最近文档"
            onClick={() => setSettingsOpen(false)}
          >
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <path d="m12.5 4.5-5.5 5.5 5.5 5.5" />
            </svg>
          </button>
        ) : (
          <img
            className="brand-logo"
            src={chrome.runtime.getURL('icons/icon32.png')}
            alt=""
            aria-hidden="true"
          />
        )}
        <div className="brand-copy">
          <p className="eyebrow">COSPACE</p>
          <h1 id="popup-title">{settingsOpen ? 'Agent 配置' : '智联文档空间'}</h1>
        </div>
        {!settingsOpen && bridge === 'online' && (
          <button
            className="connect-agent-button"
            type="button"
            aria-label="连接你的 Agent"
            onClick={() => setSettingsOpen(true)}
          >
            <Link2 size={15} strokeWidth={1.9} aria-hidden="true" />
            <span>连接你的 Agent</span>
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
            <span>{bridge === 'attention' ? '需更新' : '未连接'}</span>
            <button type="button" aria-label="重新检查桥接" onClick={() => void checkBridge()}>
              重试
            </button>
          </div>
        )}
      </header>

      {settingsOpen ? (
        <section className="settings-screen" aria-label="扩展设置">
          <h2 className="settings-prompt-title">Agent 安装提示</h2>
          <p className="settings-prompt-description">
            复制提示词配置连接；也可复制 CoSpace skill，安装到 Agent 的本地 skills 目录。
          </p>
          <textarea
            className="agent-prompt"
            aria-label="Agent 安装提示词"
            readOnly
            spellCheck={false}
            value={agentPrompt}
          />
          <button
            className="copy-prompt-button"
            type="button"
            onClick={() => void copyAgentPrompt()}
          >
            <Copy size={16} strokeWidth={1.8} aria-hidden="true" />
            复制提示词
          </button>
          <button
            className="copy-prompt-button copy-skill-button"
            type="button"
            onClick={() => void copyAgentSkill()}
          >
            <Copy size={16} strokeWidth={1.8} aria-hidden="true" />
            复制 CoSpace skill
          </button>
          <p className="action-status" role="status" aria-live="polite">
            {copyStatus || '包含 Companion 安装命令和 MCP 配置'}
          </p>
        </section>
      ) : (
        <>
          <section className="recent-section" aria-labelledby="recent-title">
            <div className="section-heading">
              <div>
                <p className="section-kicker">YOUR SPACE</p>
                <h2 id="recent-title">最近文档</h2>
              </div>
              <span className="document-count">
                {documentsLoaded ? `${documents.length} 份` : '读取中'}
              </span>
            </div>

            {!documentsLoaded && (
              <p className="empty-state" role="status">
                正在读取本地资料…
              </p>
            )}
            {documentsLoaded && documentsError && (
              <p className="empty-state" role="status">
                暂时无法读取资料库，请打开工作台重试。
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
                <strong>这里还没有文档</strong>
                <span>打开工作台，开始你的第一次审阅。</span>
              </div>
            )}

            <ul className="document-list" aria-label="最近更新的文档">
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
                        <strong>{item.title || '未命名文档'}</strong>
                        <span className="document-meta">
                          <span className={`review-state ${pendingCount > 0 ? 'pending' : ''}`}>
                            {pendingCount > 0 ? `${pendingCount} 条待处理` : '无待处理'}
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
            打开工作台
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
            <span>资料仅保存在此浏览器</span>
          </footer>
        </>
      )}
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing popup root element');
createRoot(root).render(<PopupApp />);
