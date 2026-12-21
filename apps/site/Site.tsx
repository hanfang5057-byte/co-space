import { useState } from 'react';
import { companionDownloads, extensionDownload } from './companion-downloads.ts';
import type { SiteCopy } from './copy.tsx';
import { SITE_COPY, agentInstallInstruction, osLabel } from './copy.tsx';
import type { Lang } from './copy.tsx';

declare global {
  /** Replaced by the site build with the published DSH version. */
  var __COSPACE_DSH_VERSION__: string | undefined;
}

/**
 * Fallback pin for offline builds and tests.
 *
 * `scripts/sync-install-commands.mts` rewrites this literal with the release
 * version, and `scripts/build-site.mts` replaces it with the latest published
 * version at build time. It exists so the source is valid without a network.
 */
const DSH_INSTALL_COMMAND = 'dsh plugin add dsh-plugin-space@0.3.7';

/** Published Chrome Web Store listing for the browser extension. */
const CHROME_WEB_STORE_URL =
  'https://chromewebstore.google.com/detail/cospace-%C2%B7-ai-document-wor/jockepmekohomfpoeckifgcmigffigak';

/** Version parsed from the fallback command, used when no build version is passed. */
const DSH_PLUGIN_VERSION = /@([^\s]+)$/.exec(DSH_INSTALL_COMMAND)?.[1] ?? '0.3.3';

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function Brand({ href }: { href: string }) {
  return (
    <a className="brand" href={href}>
      <img src="/assets/cospace-icon.svg" alt="" />
      <span>CoSpace</span>
    </a>
  );
}

function Footer({ lang = 'zh', privacy = false }: { lang?: Lang; privacy?: boolean }) {
  const t = SITE_COPY[lang];
  return (
    <footer className="foot">
      <div className="foot-inner">
        <Brand href={privacy ? '/' : '#top'} />
        <span className="foot-note">{t.footer.note}</span>
        {!privacy && (
          <div className="foot-links">
            <a href="/privacy/browser-extension/">{t.footer.privacy}</a>
            <a href="https://github.com/hanfang5057-byte/co-space" target="_blank" rel="noreferrer">
              {t.footer.github}
            </a>
            <a
              href="https://www.npmjs.com/package/dsh-plugin-space"
              target="_blank"
              rel="noreferrer"
            >
              {t.footer.npm}
            </a>
            <a
              href="https://github.com/hanfang5057-byte/co-space/blob/main/LICENSE"
              target="_blank"
              rel="noreferrer"
            >
              {t.footer.license}
            </a>
          </div>
        )}
      </div>
    </footer>
  );
}

function CopyButton({ command, labels }: { command: string; labels: SiteCopy['copy'] }) {
  const [label, setLabel] = useState(labels.copy);
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setLabel(labels.copied);
    } catch {
      setLabel(labels.manual);
    }
    window.setTimeout(() => setLabel(labels.copy), 1600);
  }
  return (
    <button className="copy" type="button" onClick={() => void copy()}>
      {label}
    </button>
  );
}

/** Link to the same page in the other language. */
function LangSwitch({ lang }: { lang: Lang }) {
  const t = SITE_COPY[lang];
  return (
    <a
      className="lang-switch"
      href={lang === 'zh' ? '/en/' : '/'}
      hrefLang={t.lang.hreflang}
      lang={t.lang.hreflang}
      aria-label={t.lang.aria}
    >
      {t.lang.label}
    </a>
  );
}

export function SiteApp({
  lang = 'zh',
  version = DSH_PLUGIN_VERSION,
}: {
  lang?: Lang;
  version?: string;
}) {
  const t = SITE_COPY[lang];
  const downloads = companionDownloads;
  const heroImage = `/assets/extension-workbench-${lang}.png`;
  // Kept out of the sync pattern on purpose: the build supplies the version,
  // while `DSH_INSTALL_COMMAND` above is the checked-in offline fallback.
  const command = ['dsh plugin add', `dsh-plugin-space@${version}`].join(' ');
  const instruction = downloads ? agentInstallInstruction(lang, downloads) : '';
  return (
    <>
      <a className="skip" href="#install">
        {t.skip}
      </a>
      <header className="bar">
        <div className="bar-sticky">
          <div className="bar-inner">
            <Brand href="#top" />
            <nav aria-label={t.nav.aria}>
              <a href="#install">{t.nav.install}</a>
              <a href="#use">{t.nav.use}</a>
              <a
                href="https://github.com/hanfang5057-byte/co-space"
                target="_blank"
                rel="noreferrer"
              >
                {t.nav.github}
                <span aria-hidden="true">&#8599;</span>
              </a>
            </nav>
            <div className="bar-actions">
              <LangSwitch lang={lang} />
              <a className="bar-cta" href="#dsh">
                {t.nav.cta}
              </a>
            </div>
          </div>
          <span className="bar-shadow" aria-hidden="true" />
        </div>
      </header>

      <main id="top">
        <section className="hero">
          <p className="tag">{t.hero.tag}</p>
          <h1>{t.hero.title}</h1>
          <p className="lead">{t.hero.lead}</p>
          <div className="cta-row">
            <a className="btn primary" href="#dsh">
              {t.hero.primary}
            </a>
            <a className="btn ghost" href="#browser-extension">
              {t.hero.secondary}
            </a>
          </div>
          <ul className="trust" role="list">
            {t.hero.trust.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          <figure className="shot">
            <img src={heroImage} width="1280" height="800" alt={t.hero.figureAlt} />
            <figcaption>
              {t.hero.figureCaption}{' '}
              <a className="zoom" href={heroImage} target="_blank" rel="noreferrer">
                {t.hero.fullSize}
                <span aria-hidden="true">&#8599;</span>
              </a>
            </figcaption>
          </figure>
        </section>

        <section className="install" id="install" tabIndex={-1}>
          <header className="section-head">
            <h2>{t.install.heading}</h2>
            <p>{t.install.sub}</p>
          </header>
          <div className="cards">
            <article className="card" id="dsh">
              <div className="card-head">
                <span className="mark">{t.install.dsh.mark}</span>
              </div>
              <h3>{t.install.dsh.title}</h3>
              <p className="card-lead">{t.install.dsh.lead}</p>
              <ol className="steps" role="list">
                {t.install.dsh.steps.map((step, index) => (
                  <li key={index}>{step}</li>
                ))}
              </ol>
              <ul className="features" role="list">
                {t.install.dsh.features.map((feature) => (
                  <li key={feature}>{feature}</li>
                ))}
              </ul>
              <p className="field-label">{t.install.dsh.commandLabel}</p>
              <div className="command">
                <code>
                  <span>dsh plugin add </span>
                  <span>{`dsh-plugin-space@${version}`}</span>
                </code>
                <CopyButton command={command} labels={t.copy} />
              </div>
              <p className="note">{t.install.dsh.supportNote}</p>
              <p className="note">{t.install.dsh.runtimeNote}</p>
              <p className="note">{t.install.dsh.marketNote}</p>
            </article>
            <article className="card" id="browser-extension">
              <div className="card-head">
                <span className="mark">{t.install.browser.mark}</span>
                <span className="badge">{t.install.browser.badge}</span>
              </div>
              <h3>{t.install.browser.title}</h3>
              <p className="card-lead">{t.install.browser.lead}</p>
              <ol className="steps" role="list">
                {t.install.browser.steps.map((step, index) => (
                  <li key={index}>{step}</li>
                ))}
              </ol>
              <p className="field-label">{t.install.browser.storesLabel}</p>
              <div className="stores">
                <a
                  className="store store-link"
                  href={CHROME_WEB_STORE_URL}
                  target="_blank"
                  rel="noreferrer"
                >
                  <span className="store-name">{t.install.browser.chrome}</span>
                  <span className="store-state">
                    {t.install.browser.available}
                    <span aria-hidden="true">&#8599;</span>
                  </span>
                </a>
                <div className="store">
                  <span className="store-name">{t.install.browser.edge}</span>
                  <span className="store-state">{t.install.browser.pending}</span>
                </div>
              </div>
              <p className="note">{t.install.browser.storeNote}</p>
              {extensionDownload ? (
                <>
                  <a className="btn primary download-btn" href={extensionDownload.href} download>
                    {t.install.browser.downloadLabel}
                  </a>
                  <p className="note">{t.install.browser.downloadMeta}</p>
                  <p className="note">
                    {t.install.browser.extensionVersionLabel} {extensionDownload.version} ·{' '}
                    {formatBytes(extensionDownload.size)} · sha256{' '}
                    {extensionDownload.sha256.slice(0, 12)}
                  </p>
                </>
              ) : (
                <p className="note">
                  {t.install.browser.downloadPending}{' '}
                  <a
                    href="https://github.com/hanfang5057-byte/co-space/tree/main/apps/browser-extension"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t.install.browser.sourceLink}
                    <span aria-hidden="true">&#8599;</span>
                  </a>
                </p>
              )}
              {downloads ? (
                <>
                  <p className="version">
                    {t.install.browser.versionLabel} <code>{downloads.companionVersion}</code> ·{' '}
                    <a href={downloads.manifestUrl}>{t.install.browser.manifestLabel}</a>
                  </p>
                  <details className="guide">
                    <summary>{t.install.browser.guideSummary}</summary>
                    <p className="note">{t.install.browser.guideHint}</p>
                    <div className="guide-prompt">
                      <pre>{instruction}</pre>
                      <div className="prompt-actions">
                        <CopyButton command={instruction} labels={t.copy} />
                      </div>
                    </div>
                  </details>
                  <details className="guide">
                    <summary>{t.install.browser.manualHeading}</summary>
                    <div className="downloads">
                      {downloads.assets.map((asset) => (
                        <a className="dl" key={asset.file} href={asset.href} download>
                          <span className="dl-name">
                            {osLabel(asset.os)} · {asset.arch}
                          </span>
                          <span className="dl-meta">{asset.file}</span>
                          <span className="dl-meta">
                            {formatBytes(asset.size)} · sha256 {asset.sha256.slice(0, 12)}
                          </span>
                        </a>
                      ))}
                    </div>
                    <p className="note">{t.install.browser.downloadNote}</p>
                  </details>
                </>
              ) : (
                <p className="note">{t.install.browser.pendingNote}</p>
              )}
              <p className="note">{t.install.browser.dataNote}</p>
            </article>
          </div>
        </section>

        <section className="use" id="use">
          <header className="section-head">
            <h2>{t.use.heading}</h2>
          </header>
          <ol className="flow" role="list">
            {t.use.steps.map((step, index) => (
              <li key={step.title}>
                <span>{String(index + 1).padStart(2, '0')}</span>
                <h3>{step.title}</h3>
                <p>{step.body}</p>
              </li>
            ))}
          </ol>
          <figure className="demo">
            <div className="demo-doc" aria-hidden="true">
              <p className="demo-line">
                <del>{t.use.demoBefore}</del> <ins>{t.use.demoAfter}</ins>
              </p>
              <div className="demo-actions">
                <span className="chip primary">{t.use.demoKeep}</span>
                <span className="chip">{t.use.demoReject}</span>
              </div>
            </div>
            <figcaption>{t.use.demoCaption}</figcaption>
          </figure>
          <p className="privacy">{t.use.privacyNote}</p>
        </section>
      </main>
      <Footer lang={lang} />
    </>
  );
}

export function PrivacyPage() {
  return (
    <>
      <header className="bar">
        <div className="bar-sticky">
          <div className="bar-inner">
            <Brand href="/" />
            <nav aria-label="主导航">
              <a href="/">返回首页</a>
              <a
                href="https://github.com/hanfang5057-byte/co-space/issues"
                target="_blank"
                rel="noreferrer"
              >
                联系支持
              </a>
            </nav>
          </div>
          <span className="bar-shadow" aria-hidden="true" />
        </div>
      </header>
      <main className="privacy-page">
        <p className="tag">隐私与数据</p>
        <h1>CoSpace 隐私说明 / Privacy Notice</h1>
        <p>
          <a href="#privacy-zh">简体中文</a> · <a href="#privacy-en">English</a>
        </p>
        <article id="privacy-zh" lang="zh-CN">
          <p className="privacy-updated">最后更新：2026 年 12 月 11 日</p>
          <p>
            CoSpace 有两个本机优先的入口：DeepSeek Harness 插件（dsh-plugin-space）与 Chromium
            浏览器扩展（Chrome、Microsoft Edge、Brave
            等）。本说明同时覆盖这两个入口，以及扩展配套的本机 MCP Companion。CoSpace
            不要求账号，也不把文档上传到 CoSpace 服务器。
          </p>
          <h2>适用的产品</h2>
          <ul>
            <li>
              <b>DSH 插件</b>：在 DeepSeek Harness 中运行，通过 MCP 工具与你配置的 AI 助手协作。
            </li>
            <li>
              <b>浏览器扩展</b>：Chrome、Microsoft Edge、Brave 等 Chromium
              浏览器共用同一份扩展代码；每个浏览器资料各自保存数据，互不同步。
            </li>
            <li>
              <b>本机 MCP Companion</b>：只有浏览器扩展使用；DSH 插件不依赖它。
            </li>
          </ul>
          <h2>共同的数据原则</h2>
          <p>
            两个入口都不要求 CoSpace 账号，不包含遥测或行为统计，不把文档、评论、建议或备份上传到
            CoSpace 服务器，也不出售这些数据。只有你在 AI
            助手中明确发起操作时，指定内容才会经本机交给该助手。
          </p>
          <h2>浏览器扩展处理的数据</h2>
          <p>
            扩展会在当前浏览器资料库的 IndexedDB
            保存用户创建或导入的文档，以及文件夹、评论、修改建议、审阅决定、协作偏好和用于安全重试的操作记录。扩展不读取当前网页内容，也不要求
            CoSpace 用户账号。Chrome 与 Microsoft Edge
            等不同浏览器的资料库彼此独立，扩展不会在它们之间同步或复制数据。
          </p>
          <h2>DSH 插件处理的数据</h2>
          <p>
            插件把文档、评论、修改建议、审阅决定和操作记录保存在 DSH 插件资料库的本机 SQLite 文件（
            <code>~/.cospace/agents/dsh/review.sqlite</code>，可用
            <code>COSPACE_WEB_HOME</code> 指定其他位置）。MCP 工具与带认证的本机 HTTP/SSE 路由都在
            DSH 进程内运行，没有额外守护进程，也不读取浏览器网页。评论只在你明确要求后才发送给 AI
            助手；建议只有在你采纳后才生效。
          </p>
          <h2>连接 AI 助手与第三方处理</h2>
          <p>
            扩展申请的 <code>nativeMessaging</code> 权限用于连接你自行安装的 CoSpace MCP
            Companion；通用安装器会为每个已安装的 Chromium 浏览器登记本机桥接。连接后，AI 助手可通过
            MCP 工具读取你指定的 CoSpace
            文档及相关评论并提交修改建议；扩展不会替你自动采纳或拒绝建议，也不会自动发送评论。DSH
            插件的 MCP 连接同样只建立在 DSH 进程与本机助手之间。
          </p>
          <p>
            当你把文档或评论交给已配置的 AI 助手处理时，该助手或其 AI
            服务可能会依据你的任务处理这些内容。此类处理受你所用 AI 助手和 AI
            服务各自的隐私条款约束；CoSpace 无法控制其保留或使用方式。
          </p>
          <h2>诊断信息</h2>
          <p>
            两个入口的诊断记录都只留在本机：DSH 插件写入 DSH
            宿主的本机日志；扩展把记录暂存在当前页面内存，并可能显示在本机开发者控制台。两者都不会自动上传诊断记录；只有你主动复制或导出时，扩展的记录才会离开浏览器。记录不应包含文档正文、评论、建议、提示词、凭据或原始异常信息。
          </p>
          <h2>备份、保留与删除</h2>
          <p>
            浏览器扩展可在设置页导出完整 JSON
            备份。备份包含审阅内容和偏好，文件未加密；用户应自行妥善保管。恢复仅能写入空的 CoSpace
            浏览器资料库，不会覆盖已有资料。单个备份文件上限为 32 MB。
          </p>
          <p>
            DSH 插件的数据保存在本机 SQLite
            资料库中；迁移脚本在导入旧结构前会创建并校验备份，日常请直接备份该资料库文件。
          </p>
          <p>
            数据保留在本机，直到你删除 DSH
            插件资料库、清除浏览器扩展数据或移除扩展。卸载或清除数据可能删除本机资料；重要资料请先备份。Chrome
            与 Microsoft Edge 的资料库需要分别备份。
          </p>
          <h2>本说明的适用范围</h2>
          <p>
            本说明覆盖 CoSpace DSH 插件、浏览器扩展（含 Chrome Web Store 与 Microsoft Edge Add-ons
            分发版本）及扩展配套的本机 MCP Companion。第三方 AI 助手与 AI 服务、DSH
            宿主、浏览器本身以及各扩展商店分别适用其自身政策。
          </p>
          <h2>联系支持</h2>
          <p>
            如需反馈隐私或安全问题，请通过{' '}
            <a href="https://github.com/hanfang5057-byte/co-space/issues">CoSpace GitHub Issues</a>{' '}
            联系项目维护者。请不要在公开 issue 中提交文档、评论、备份文件或凭据。
          </p>
        </article>
        <article id="privacy-en" lang="en">
          <h2>CoSpace Privacy Notice</h2>
          <p className="privacy-updated">Last updated: December 11, 2026</p>
          <p>
            CoSpace has two local-first entry points: the DeepSeek Harness plugin (dsh-plugin-space)
            and the Chromium browser extension (Chrome, Microsoft Edge, Brave, and others). This
            notice covers both, plus the local MCP Companion used by the extension. CoSpace does not
            require an account and does not upload documents to CoSpace servers.
          </p>
          <h3>Products this notice covers</h3>
          <ul>
            <li>
              <b>DSH plugin</b>: runs inside DeepSeek Harness and collaborates with the AI assistant
              you configure through MCP tools.
            </li>
            <li>
              <b>Browser extension</b>: Chrome, Microsoft Edge, Brave, and other Chromium browsers
              share one extension build; each browser profile keeps its own data and the extension
              never syncs between them.
            </li>
            <li>
              <b>Local MCP Companion</b>: used only by the browser extension; the DSH plugin does
              not depend on it.
            </li>
          </ul>
          <h3>Shared data principles</h3>
          <p>
            Neither entry point requires a CoSpace account, includes telemetry or usage analytics,
            uploads documents, comments, suggestions, or backups to CoSpace servers, or sells that
            data. Content reaches your assistant only when you explicitly ask it to act.
          </p>
          <h3>Data the browser extension handles</h3>
          <p>
            The extension stores documents you create or import, along with folders, comments,
            suggested edits, review decisions, collaboration preferences, and operation records used
            for safe retries in IndexedDB in the current browser profile. It does not read the
            active webpage and does not require a CoSpace account. Chrome and Microsoft Edge keep
            separate profiles, and the extension never syncs or copies data between them.
          </p>
          <h3>Data the DSH plugin handles</h3>
          <p>
            The plugin stores documents, comments, suggested edits, review decisions, and operation
            records in a local SQLite file inside the DSH plugin profile (
            <code>~/.cospace/agents/dsh/review.sqlite</code>, or the location set by{' '}
            <code>COSPACE_WEB_HOME</code>). MCP tools and authenticated local HTTP/SSE routes run
            inside the DSH process; there is no extra daemon and the plugin cannot read browser
            pages. Comments are sent to the AI assistant only after you ask, and suggestions take
            effect only after you accept them.
          </p>
          <h3>Connecting an AI assistant</h3>
          <p>
            The <code>nativeMessaging</code> permission connects the extension to the CoSpace MCP
            Companion that you install on your computer; the shared installer registers the bridge
            for every installed Chromium browser. After you initiate an action in your AI assistant
            and connect the bridge, the assistant can use MCP tools to read the CoSpace documents
            and related comments you specify, then submit suggested edits. The extension never
            accepts or rejects suggestions for you and does not send comments automatically. The DSH
            plugin's MCP connection stays between its own process and your assistant.
          </p>
          <p>
            When you ask an AI assistant to process a document or comment, that assistant or its AI
            service may handle the content to fulfill your request. Its own privacy terms apply to
            that processing; CoSpace cannot control how the service retains or uses the content.
          </p>
          <h3>Diagnostics</h3>
          <p>
            Diagnostic records for both entry points stay local: the DSH plugin writes to the DSH
            host's local log, and the extension keeps records in the current page's memory where
            they may appear in the local developer console. Neither uploads them automatically, and
            extension records leave the browser only if you choose to copy or export them. Records
            are designed to exclude document text, comments, suggestions, prompts, credentials, and
            raw exception details.
          </p>
          <h3>Backups, retention, and deletion</h3>
          <p>
            You can export a complete JSON backup from the extension settings. It includes document
            data and preferences, is not encrypted, and is limited to 32 MB per file. Restore works
            only in an empty CoSpace browser profile and does not overwrite existing data. Keep
            backup files somewhere safe.
          </p>
          <p>
            The DSH plugin keeps its data in the local SQLite profile; migration scripts create and
            verify a backup before importing an older schema, and day-to-day backups are a copy of
            that database file.
          </p>
          <p>
            Data remains on your machine until you delete the DSH plugin profile, clear browser
            extension data, or remove the extension. Uninstalling or clearing data may delete local
            records; export a backup first if you want to keep them. Back up Chrome and Microsoft
            Edge profiles separately.
          </p>
          <h3>Scope of this notice</h3>
          <p>
            This notice covers the CoSpace DSH plugin, the browser extension (including the Chrome
            Web Store and Microsoft Edge Add-ons builds), and the extension's local MCP Companion.
            Separate privacy terms apply to third-party AI assistants and services, the DSH host,
            browsers themselves, and each extension store.
          </p>
          <h3>Contact</h3>
          <p>
            For privacy or security concerns, contact the project maintainers through{' '}
            <a href="https://github.com/hanfang5057-byte/co-space/issues">CoSpace GitHub Issues</a>.
            Please do not post documents, comments, backups, or credentials in a public issue.
          </p>
        </article>
      </main>
      <Footer privacy />
    </>
  );
}
