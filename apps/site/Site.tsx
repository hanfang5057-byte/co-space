import { Fragment, useEffect, useState } from 'react';
import { DEFAULT_DSH_LATEST_URL, fetchLatestDshVersion } from './dsh-version.ts';
import type { SiteCopy } from './copy.tsx';
import { SITE_COPY } from './copy.tsx';
import type { Lang } from './copy.tsx';

declare global {
  /** Replaced by the site build with the static fallback DSH version. */
  var __COSPACE_DSH_VERSION__: string | undefined;
  /** Replaced by the site build with the registry endpoint for live version lookup. */
  var __COSPACE_DSH_LATEST_URL__: string | undefined;
}

/**
 * Fallback pin for offline builds and tests.
 *
 * The published page refreshes this command from the npm registry in the
 * browser. `scripts/build-site.mts` injects the repository marker as the
 * initial static fallback; this literal keeps the source valid without a build.
 */
const DSH_INSTALL_COMMAND = 'dsh plugin add dsh-plugin-space@0.3.7';

/** Published Chrome Web Store listing for the browser extension. */
const CHROME_WEB_STORE_URL =
  'https://chromewebstore.google.com/detail/cospace-%C2%B7-ai-document-wor/jockepmekohomfpoeckifgcmigffigak';
const EXTENSION_RELEASES_URL = 'https://github.com/hanfang5057-byte/co-space/releases';
const REPOSITORY_URL = 'https://github.com/hanfang5057-byte/co-space';
const ISSUES_URL = `${REPOSITORY_URL}/issues`;

/** Version parsed from the fallback command, used when no build version is passed. */
const DSH_PLUGIN_VERSION = /@([^\s]+)$/.exec(DSH_INSTALL_COMMAND)?.[1] ?? '0.3.3';

const DSH_LATEST_URL =
  typeof __COSPACE_DSH_LATEST_URL__ === 'undefined'
    ? DEFAULT_DSH_LATEST_URL
    : __COSPACE_DSH_LATEST_URL__;

function ArrowRightIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 18 18"
      fill="none"
    >
      <path
        d="M3 9h12M10 4l5 5-5 5"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CheckIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
    >
      <circle cx="7" cy="7" r="6" stroke="currentColor" strokeWidth="1" />
      <path
        d="M4 7l2 2 4-4"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CrossIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
    >
      <path d="M3 3l8 8M11 3l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function CopyIcon({ className }: { className?: string }) {
  return (
    <svg
      className={className}
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
    >
      <rect x="4.5" y="4.5" width="7" height="7" rx="1" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M9.5 4.5V3.4A1.4 1.4 0 0 0 8.1 2H3.4A1.4 1.4 0 0 0 2 3.4v4.7a1.4 1.4 0 0 0 1.4 1.4h1.1"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function MenuIcon() {
  return (
    <svg aria-hidden="true" width="22" height="22" viewBox="0 0 22 22" fill="none">
      <path
        d="M3 6h16M3 11h16M3 16h10"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

function Brand({ href }: { href: string }) {
  return (
    <a className="brand" href={href}>
      <img src="/assets/cospace-icon.svg" alt="" width="36" height="36" />
      <span>CoSpace</span>
    </a>
  );
}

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

function SiteHeader({ lang = 'zh', privacy = false }: { lang?: Lang; privacy?: boolean }) {
  const t = SITE_COPY[lang];
  const privacyLinks = [
    { href: '/', label: '返回首页' },
    { href: ISSUES_URL, label: '联系支持', external: true },
  ] as const;
  const productLinks = [
    { href: '#why', label: t.nav.why },
    { href: '#use', label: t.nav.use },
    { href: '#install', label: t.nav.install },
    { href: REPOSITORY_URL, label: t.nav.github, external: true },
  ] as const;
  const links = privacy ? privacyLinks : productLinks;
  return (
    <header className="site-header">
      <div className="shell site-header__inner">
        <Brand href={privacy ? '/' : '#top'} />
        <nav className="site-nav" aria-label={privacy ? '主导航' : t.nav.aria}>
          {links.map((link) => (
            <a
              key={link.href}
              href={link.href}
              {...('external' in link && link.external
                ? { target: '_blank', rel: 'noreferrer' }
                : {})}
            >
              {link.label}
            </a>
          ))}
        </nav>
        <div className="site-header__actions">
          {!privacy && <LangSwitch lang={lang} />}
          {!privacy && (
            <a className="site-header__cta" href="#install">
              {t.nav.cta}
              <ArrowRightIcon className="button__icon" />
            </a>
          )}
          {!privacy && (
            <a className="site-header__install" href="#install">
              {t.nav.installShort}
            </a>
          )}
          <details className="site-menu">
            <summary aria-label={privacy ? '打开导航菜单' : t.nav.menu}>
              <MenuIcon />
            </summary>
            <div className="site-menu__panel">
              {links.map((link) => (
                <a
                  key={`menu-${link.href}`}
                  href={link.href}
                  {...('external' in link && link.external
                    ? { target: '_blank', rel: 'noreferrer' }
                    : {})}
                >
                  {link.label}
                </a>
              ))}
              {!privacy && <LangSwitch lang={lang} />}
            </div>
          </details>
        </div>
      </div>
    </header>
  );
}

function HeroProof({ proof }: { proof: SiteCopy['hero']['proof'] }) {
  return (
    <div className="hero__visual" aria-hidden="true">
      <div className="proof-wrap">
        <div className="proof">
          <div className="proof__content">
            <div className="proof__meta">
              <span className="proof__label">{proof.label}</span>
              <span className="proof__index">{proof.index}</span>
            </div>
            <span className="proof__rule" />
            <div className="proof__title-block">
              <p className="proof__title">{proof.title}</p>
              <p className="proof__meta-line">{proof.meta}</p>
            </div>
            <p className="proof__section">{proof.section}</p>
            <div className="proof__diff">
              <del className="proof__old">{proof.before}</del>
              <ins className="proof__new">{proof.after}</ins>
            </div>
            <p className="proof__reason">{proof.reason}</p>
          </div>
          <div className="proof__decision">
            <span className="proof__rule" />
            <div className="proof__decision-meta">
              <span className="proof__label">{proof.decision}</span>
              <span className="proof__index">{proof.decisionIndex}</span>
            </div>
            <div className="proof__actions">
              <span className="proof__button proof__button--reject">
                <CrossIcon />
                {proof.reject}
              </span>
              <span className="proof__button proof__button--accept">
                <CheckIcon />
                {proof.accept}
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Ticker({ desktop, mobile }: { desktop: readonly string[]; mobile: readonly string[] }) {
  const render = (items: readonly string[]) =>
    items.map((item, index) => (
      <Fragment key={item}>
        {index > 0 && <span className="ticker__dot" />}
        <span className="ticker__item">{item}</span>
      </Fragment>
    ));
  return (
    <div className="ticker" aria-hidden="true">
      <div className="shell ticker__inner ticker__desktop">{render(desktop)}</div>
      <div className="shell ticker__inner ticker__mobile">{render(mobile)}</div>
    </div>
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
      <CopyIcon />
      {label}
    </button>
  );
}

function FeatureList({ items }: { items: readonly string[] }) {
  return (
    <ul className="install-features features" role="list">
      {items.map((item) => (
        <li key={item}>
          <CheckIcon className="check-icon" />
          <span>{item}</span>
        </li>
      ))}
    </ul>
  );
}

function SiteFooter({ lang = 'zh', privacy = false }: { lang?: Lang; privacy?: boolean }) {
  const t = SITE_COPY[lang];
  return (
    <footer className="site-footer">
      <div className="shell site-footer__inner">
        <div className="site-footer__top">
          <div className="site-footer__brand">
            <Brand href={privacy ? '/' : '#top'} />
            <p className="site-footer__tagline">{t.footer.tagline}</p>
            <p className="site-footer__blurb">{t.footer.blurb}</p>
          </div>
          <nav className="site-footer__links" aria-label={t.nav.aria}>
            {t.footer.groups.map((group) => (
              <div className="site-footer__group" key={group.title}>
                <p className="site-footer__group-title">{group.title}</p>
                {group.links.map((link) => (
                  <a
                    key={link.label}
                    href={privacy && link.href.startsWith('#') ? `/${link.href}` : link.href}
                    {...(link.href.startsWith('http')
                      ? { target: '_blank', rel: 'noreferrer' }
                      : {})}
                  >
                    {link.label}
                  </a>
                ))}
              </div>
            ))}
          </nav>
        </div>
        <span className="site-footer__rule" />
        <div className="site-footer__bottom">
          <p>{t.footer.copyright}</p>
          <p className="site-footer__colophon">{t.footer.colophon}</p>
        </div>
        <p className="site-footer__ghost" aria-hidden="true">
          CoSpace
        </p>
      </div>
    </footer>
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
  const [liveVersion, setLiveVersion] = useState(version);
  useEffect(() => {
    if (!DSH_LATEST_URL) return;
    let active = true;
    void fetchLatestDshVersion(fetch, DSH_LATEST_URL).then((latest) => {
      if (active && latest !== null) setLiveVersion(latest);
    });
    return () => {
      active = false;
    };
  }, []);
  // Kept out of the sync pattern on purpose: the page supplies the build
  // fallback and refreshes the version from the registry at runtime.
  const command = ['dsh plugin add', `dsh-plugin-space@${liveVersion}`].join(' ');
  const screenshot = `/assets/extension-workbench-${lang}.png`;
  return (
    <>
      <a className="skip" href="#install">
        {t.skip}
      </a>
      <SiteHeader lang={lang} />
      <main id="top">
        <section className="hero">
          <div className="shell hero__grid">
            <div className="hero__copy">
              <p className="hero__eyebrow">
                <span className="signal-dot" aria-hidden="true" />
                <span>{t.hero.eyebrow}</span>
                <span className="hero__eyebrow-index">/ {t.hero.volume}</span>
              </p>
              <h1 className="hero__title">{t.hero.title}</h1>
              <p className="hero__lead">{t.hero.lead}</p>
              <div className="cta-row hero__cta">
                <a className="button button--paper" href="#dsh">
                  {t.hero.primary}
                  <ArrowRightIcon className="button__icon" />
                </a>
                <a className="button button--outline-light" href="#browser-extension">
                  {t.hero.secondary}
                  <ArrowRightIcon className="button__icon" />
                </a>
              </div>
              <ul className="hero__trust" role="list">
                {t.hero.trust.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
            <HeroProof proof={t.hero.proof} />
          </div>
        </section>

        <Ticker desktop={t.ticker.desktop} mobile={t.ticker.mobile} />

        <section className="values" id="why">
          <div className="shell values__inner">
            <header className="values__header">
              <div className="values__heading">
                <p className="eyebrow">{t.values.eyebrow}</p>
                <h2 className="values__title">{t.values.title}</h2>
              </div>
              <div className="values__intro">
                <span className="values__rule" aria-hidden="true" />
                <p>{t.values.intro}</p>
              </div>
            </header>
            <div className="values__grid">
              <article className="pillar pillar--dark">
                <div className="pillar__top">
                  <p className="eyebrow eyebrow--dark">{t.values.proposal.label}</p>
                  <h3 className="pillar__title">{t.values.proposal.title}</h3>
                  <p className="pillar__body">{t.values.proposal.body}</p>
                </div>
                <div className="pillar__flow" aria-hidden="true">
                  <span className="pillar__flow-proposal">{t.values.proposal.flow[0]}</span>
                  <span className="pillar__flow-line" />
                  <span className="pillar__flow-decide">{t.values.proposal.flow[1]}</span>
                  <span className="pillar__flow-line" />
                  <span className="pillar__flow-doc">{t.values.proposal.flow[2]}</span>
                </div>
              </article>
              <div className="values__stack">
                <article className="pillar pillar--clear">
                  <p className="eyebrow">{t.values.diffs.label}</p>
                  <h3 className="pillar__subtitle">{t.values.diffs.title}</h3>
                  <p className="pillar__copy">{t.values.diffs.body}</p>
                  <p className="mini-diff">
                    <del>{t.values.diffs.before}</del>
                    <ArrowRightIcon className="mini-diff__arrow" />
                    <ins>{t.values.diffs.after}</ins>
                  </p>
                </article>
                <article className="pillar pillar--local">
                  <p className="eyebrow">{t.values.local.label}</p>
                  <h3 className="pillar__subtitle">{t.values.local.title}</h3>
                  <p className="pillar__copy">{t.values.local.body}</p>
                  <ul className="tag-list" role="list">
                    {t.values.local.tags.map((tag) => (
                      <li className="tag-item" key={tag}>
                        {tag}
                      </li>
                    ))}
                  </ul>
                </article>
              </div>
            </div>
          </div>
        </section>

        <section className="demo" id="use">
          <div className="shell demo__inner">
            <header className="demo__header">
              <div className="demo__heading">
                <p className="eyebrow eyebrow--dark">{t.demo.eyebrow}</p>
                <h2 className="demo__title">{t.demo.title}</h2>
              </div>
              <p className="demo__intro">{t.demo.intro}</p>
            </header>
            <figure className="product-shot">
              <div className="product-shot__frame">
                <img
                  src={screenshot}
                  width="1280"
                  height="800"
                  alt={t.demo.alt}
                  loading="lazy"
                  decoding="async"
                />
              </div>
              <figcaption className="product-shot__caption">
                <span>{t.demo.caption}</span>
                <span className="product-shot__meta">{t.demo.meta}</span>
              </figcaption>
            </figure>
            <ol className="steps demo__steps" role="list">
              {t.demo.steps.map((step, index) => (
                <li className="step" key={step.title}>
                  <span className="step__rule" />
                  <span className="step__number">{String(index + 1).padStart(2, '0')}</span>
                  <h3 className="step__title">{step.title}</h3>
                  <p className="step__body">{step.body}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section className="install" id="install" tabIndex={-1}>
          <div className="shell install__inner">
            <header className="install__header">
              <div className="install__heading">
                <p className="eyebrow">{t.install.eyebrow}</p>
                <h2 className="install__title">{t.install.title}</h2>
              </div>
              <p className="install__intro">{t.install.intro}</p>
            </header>
            <div className="install__grid">
              <article className="install-card install-card--dark" id="dsh">
                <div className="install-card__intro">
                  <div className="install-card__label-row">
                    <span className="install-card__label mark">{t.install.dsh.label}</span>
                    <span className="install-card__version">{`v${liveVersion}`}</span>
                  </div>
                  <h3 className="install-card__title">{t.install.dsh.title}</h3>
                  <p className="install-card__copy">{t.install.dsh.lead}</p>
                </div>
                <FeatureList items={t.install.dsh.features} />
                <div className="install-card__bottom">
                  <div className="command">
                    <code>
                      <span>dsh plugin add </span>
                      <span>{`dsh-plugin-space@${liveVersion}`}</span>
                    </code>
                    <CopyButton command={command} labels={t.copy} />
                  </div>
                  <p className="install-next">{t.install.dsh.nextStep}</p>
                  <p className="note">{t.install.dsh.support}</p>
                </div>
              </article>
              <article className="install-card install-card--light" id="browser-extension">
                <div className="install-card__intro">
                  <div className="install-card__label-row">
                    <span className="install-card__label mark">{t.install.browser.label}</span>
                    <span className="badge">{t.install.browser.badge}</span>
                  </div>
                  <h3 className="install-card__title">{t.install.browser.title}</h3>
                  <p className="install-card__copy">{t.install.browser.lead}</p>
                </div>
                <FeatureList items={t.install.browser.features} />
                <div className="install-card__bottom">
                  <a
                    className="button button--blue store-btn"
                    href={CHROME_WEB_STORE_URL}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t.install.browser.install}
                    <ArrowRightIcon className="button__icon" />
                  </a>
                  <div className="install-links store-row">
                    <span className="install-links__edge">
                      {t.install.browser.edge} · {t.install.browser.edgeState}
                    </span>
                    <p className="zip-fallback">
                      <a href={EXTENSION_RELEASES_URL} target="_blank" rel="noreferrer">
                        {t.install.browser.zip}
                      </a>
                    </p>
                  </div>
                  <p className="install-next">{t.install.browser.nextStep}</p>
                </div>
              </article>
            </div>
          </div>
        </section>

        <section className="faq" id="faq">
          <div className="shell faq__grid">
            <div className="faq__intro">
              <p className="eyebrow">{t.faq.eyebrow}</p>
              <h2 className="faq__title">{t.faq.title}</h2>
              <p className="faq__lead">{t.faq.intro}</p>
              <a className="faq__link" href={REPOSITORY_URL} target="_blank" rel="noreferrer">
                {t.faq.link}
              </a>
            </div>
            <div className="faq-list">
              {t.faq.items.map((item, index) => (
                <article className="faq-item" key={item.q}>
                  <div className="faq-item__question-row">
                    <span className="faq-item__num">{String(index + 1).padStart(2, '0')}</span>
                    <h3 className="faq-item__question">
                      <span className="desktop-only">{item.q}</span>
                      <span className="mobile-only">{item.shortQ ?? item.q}</span>
                    </h3>
                  </div>
                  <p className="faq-item__answer">{item.a}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        <section className="final-cta">
          <span className="final-cta__watermark" aria-hidden="true">
            {lang === 'zh' ? '定' : 'Decide'}
          </span>
          <div className="shell final-cta__inner">
            <p className="final-cta__eyebrow">{t.cta.eyebrow}</p>
            <h2 className="final-cta__title">{t.cta.title}</h2>
            <p className="final-cta__sub">{t.cta.sub}</p>
            <div className="cta-row final-cta__buttons">
              <a className="button button--paper" href="#dsh">
                {t.cta.primary}
                <ArrowRightIcon className="button__icon" />
              </a>
              <a className="button button--outline-light" href="#browser-extension">
                {t.cta.secondary}
                <ArrowRightIcon className="button__icon" />
              </a>
            </div>
            <p className="final-cta__trust">{t.cta.trust.join('   /   ')}</p>
          </div>
        </section>
      </main>
      <SiteFooter lang={lang} />
    </>
  );
}

export function PrivacyPage() {
  return (
    <>
      <SiteHeader privacy />
      <main className="privacy-page">
        <p className="tag">隐私与数据</p>
        <h1>CoSpace 隐私说明 / Privacy Notice</h1>
        <p>
          <a href="#privacy-zh">简体中文</a> · <a href="#privacy-en">English</a>
        </p>
        <article id="privacy-zh" lang="zh-CN">
          <p className="privacy-updated">最后更新：2026 年 12 月 22 日</p>
          <p>
            CoSpace 有两个本机优先的入口：DeepSeek Harness 插件（dsh-plugin-space）与 Chromium
            浏览器扩展（Chrome、Microsoft Edge、Brave
            等）。本说明同时覆盖这两个入口，以及扩展配套的本机 MCP Companion。CoSpace 不需要你注册
            CoSpace 账号，也不会把文档上传到 CoSpace 服务器。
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
            CoSpace 服务器，也不出售这些数据。评论不会自动发送给助手；只有你在 AI
            助手中明确发起操作时，指定文档及相关评论才会经本机交给该助手。第三方 AI
            服务也可能按其条款处理这些内容。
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
            DSH 进程内运行，没有额外守护进程，也不读取浏览器网页。评论不会自动发送；只有你在 AI
            助手中明确要求处理文档时，相关评论才可被读取。建议只有在你采纳后才生效。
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
          <p className="privacy-updated">Last updated: December 22, 2026</p>
          <p>
            CoSpace has two local-first entry points: the DeepSeek Harness plugin (dsh-plugin-space)
            and the Chromium browser extension (Chrome, Microsoft Edge, Brave, and others). This
            notice covers both, plus the local MCP Companion used by the extension. CoSpace does not
            require a CoSpace account and does not upload documents to CoSpace servers.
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
            data. Comments are not sent to an assistant automatically; only when you explicitly ask
            an AI assistant to act are the specified document and related comments passed to it
            through the local bridge. A third-party AI service may process that content under its
            own terms.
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
            pages. Comments are not sent automatically; only when you explicitly ask an AI assistant
            to work on a document can related comments be read. Suggestions take effect only after
            you accept them.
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
      <SiteFooter privacy />
    </>
  );
}
