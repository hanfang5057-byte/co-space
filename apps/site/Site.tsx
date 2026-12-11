import { useState } from 'react';
import { companionDownloads } from './companion-downloads.ts';
import type { CompanionDownloads } from './companion-downloads.ts';

const OS_LABELS: Record<string, string> = { darwin: 'macOS', linux: 'Linux', windows: 'Windows' };

function osLabel(os: string): string {
  return OS_LABELS[os] ?? os;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** Copyable instruction the user hands to their Agent for a local install. */
function agentInstallInstruction(downloads: CompanionDownloads): string {
  const platforms = downloads.assets
    .map((asset) => `- ${osLabel(asset.os)} ${asset.arch}：${asset.file}`)
    .join('\n');
  return [
    '请帮我安装 CoSpace 浏览器连接器（Rust Companion），并保留我已有的 MCP、skill 和浏览器设置。',
    '',
    `版本清单：${downloads.manifestUrl}`,
    '',
    '1. 打开清单，按当前系统和 CPU 架构选择压缩包：',
    platforms,
    '2. 下载后先核对清单里的 size 和 sha256，再解压出清单里的 binary（Windows 是 .exe）。校验不通过就停止，不要跳过。',
    '3. 把可执行文件安装到用户目录下的稳定路径并加入 PATH（不需要管理员权限），保留执行权限；只改动 CoSpace 相关文件。',
    '4. 按清单里的 skills 下载 SKILL.md，安装为名为 cospace-review 的 skill。',
    '5. 在 MCP 配置里新增一个 stdio 服务，命令为 cospace-companion mcp。写配置前先备份，只新增 CoSpace 条目。',
    '6. 运行 cospace-companion install-host --extension-id <扩展页面显示的 ID> 注册浏览器 Native Messaging Host；只注册 CoSpace 这一项。',
    '7. 完成后告诉我需要重启哪个助手，以及在浏览器扩展里做一次只读验收的步骤；任一步失败时给出具体命令和错误。',
  ].join('\n');
}

function Brand({ href, icon = 'assets/cospace-icon.svg' }: { href: string; icon?: string }) {
  return (
    <a className="brand" href={href}>
      <img src={icon} alt="" />
      <span>CoSpace</span>
    </a>
  );
}

function Footer({ privacy = false }: { privacy?: boolean }) {
  const home = privacy ? '../../' : '#top';
  return (
    <footer className="foot">
      <div className="foot-inner">
        <Brand href={home} icon={privacy ? '../../assets/cospace-icon.svg' : undefined} />
        <span className="foot-note">AI 帮你完善文档，采纳与否由你决定。</span>
        {!privacy && (
          <div className="foot-links">
            <a href="privacy/browser-extension/">浏览器插件隐私说明</a>
            <a href="https://github.com/hanfang5057-byte/co-space" target="_blank" rel="noreferrer">
              GitHub
            </a>
            <a
              href="https://www.npmjs.com/package/dsh-plugin-space"
              target="_blank"
              rel="noreferrer"
            >
              npm
            </a>
            <a
              href="https://github.com/hanfang5057-byte/co-space/blob/main/LICENSE"
              target="_blank"
              rel="noreferrer"
            >
              MIT
            </a>
          </div>
        )}
      </div>
    </footer>
  );
}

function CopyButton({ command }: { command: string }) {
  const [label, setLabel] = useState('复制');
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setLabel('已复制');
    } catch {
      setLabel('请手动复制');
    }
    window.setTimeout(() => setLabel('复制'), 1600);
  }
  return (
    <button className="copy" type="button" onClick={() => void copy()}>
      {label}
    </button>
  );
}

export function SiteApp() {
  const downloads = companionDownloads;
  const instruction = downloads ? agentInstallInstruction(downloads) : '';
  return (
    <>
      <a className="skip" href="#install">
        跳到安装
      </a>
      <header className="bar">
        <Brand href="#top" />
        <nav aria-label="主导航">
          <a href="#install">下载</a>
          <a href="#use">使用</a>
          <a href="https://github.com/hanfang5057-byte/co-space" target="_blank" rel="noreferrer">
            GitHub<span aria-hidden="true">&#8599;</span>
          </a>
        </nav>
        <a className="bar-cta" href="#dsh">
          安装 DSH 插件
        </a>
      </header>

      <main id="top">
        <section className="hero">
          <p className="tag">CoSpace</p>
          <h1>
            和 AI 一起写，
            <br />
            把决定权留给<em>自己</em>。
          </h1>
          <p className="lead">
            让 AI 助手起草并提出修改建议。每一处变化都清晰可见，由你决定是否采纳。
          </p>
          <div className="cta-row">
            <a className="btn primary" href="#dsh">
              安装 DSH 插件
            </a>
            <a className="btn ghost" href="#dsh">
              在 DSH 中安装
            </a>
          </div>
          <figure className="shot">
            <img
              src="assets/preview-desktop.png"
              width="1920"
              height="1170"
              alt="CoSpace 文档工作台展示修改建议和评论。"
            />
            <figcaption>在文档中留下评论，逐条决定是否采纳 AI 助手提出的修改。</figcaption>
          </figure>
        </section>

        <section className="install" id="install">
          <header className="section-head">
            <h2>选择你的入口</h2>
            <p>选择 DSH 插件，或使用独立的浏览器插件。</p>
          </header>
          <div className="cards">
            <article className="card" id="dsh">
              <div className="card-head">
                <span className="mark">DSH 插件</span>
              </div>
              <h3>dsh-plugin-space</h3>
              <p className="card-lead">
                在 DSH 对话中引用文档，让 AI 助手提出修改建议，再逐条决定是否采纳。
              </p>
              <ol className="steps">
                <li>
                  打开 DSH 左侧 <b>Plugins</b>，点 <b>Add plugin</b>。
                </li>
                <li>输入下方命令中的插件和版本，确认安装后启用。</li>
                <li>
                  从左侧栏进入 <b>CoSpace</b>。
                </li>
              </ol>
              <div className="command">
                <code>dsh plugin add dsh-plugin-space@0.3.2</code>
                <CopyButton command="dsh plugin add dsh-plugin-space@0.3.2" />
              </div>
              <p className="note">
                支持 DSH <code>0.2.3-alpha.2</code> 及以上（已实测 <code>0.2.3-alpha.2</code>–
                <code>0.2.3-alpha.4</code>，后续版本同样加载）· · Node.js 24.x（≥24.22.3）或
                ≥26.13.1（与宿主引擎范围一致）
              </p>
              <p className="note">
                想从市场发现：在 <b>Experimental plugins</b> 开启 <b>Custom plugin indexes</b>
                ，再添加
                <a
                  href="https://cospace.hakov.cn/market/index.json"
                  target="_blank"
                  rel="noreferrer"
                >
                  索引源<span aria-hidden="true">&#8599;</span>
                </a>
                。
              </p>
            </article>
            <article className="card" id="browser-extension">
              <div className="card-head">
                <span className="mark">浏览器插件</span>
                <span className="badge">商店审核中</span>
              </div>
              <h3>CoSpace · AI 文档协作</h3>
              <p className="card-lead">
                独立的 Chromium 浏览器扩展。连接本机 Rust Companion 后，你配置的 AI
                助手可以读取指定文档并提出修改建议；文档保存在当前浏览器中，由你决定是否采纳。
              </p>
              <ol className="steps">
                <li>
                  扩展正在 Chrome
                  应用商店审核中，通过后这里会换成商店安装按钮；在此之前不提供安装链接。
                </li>
                <li>复制下面的安装指引，交给你的 AI 助手（Agent）。</li>
                <li>
                  Agent 会下载对应平台的 Rust Companion 和 skill，配置
                  MCP，并注册浏览器桥接；完成后重启助手，在扩展里做一次只读验收。
                </li>
              </ol>
              {downloads ? (
                <>
                  <p className="version">
                    当前连接器版本 <code>{downloads.companionVersion}</code> ·{' '}
                    <a href={downloads.manifestUrl}>版本清单</a>
                  </p>
                  <div className="guide-prompt">
                    <pre>{instruction}</pre>
                    <div className="prompt-actions">
                      <CopyButton command={instruction} />
                    </div>
                  </div>
                  <h4>手动下载</h4>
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
                  <p className="note">
                    压缩包、skill 和清单来自同一站点；Agent 会先核对 SHA-256，再安装到用户目录。
                  </p>
                </>
              ) : (
                <p className="note">
                  连接器下载尚未发布：发布后这里会显示各平台的压缩包、大小与
                  SHA-256。扩展商店审核通过前也不会提供安装链接。
                </p>
              )}
              <p className="note">浏览器插件与 DSH 插件使用独立数据，不共享或复制彼此的文档。</p>
            </article>
          </div>
        </section>

        <section className="use" id="use">
          <header className="section-head">
            <h2>工作方式</h2>
          </header>
          <ol className="flow">
            <li>
              <span>01</span>
              <h3>选择文档</h3>
              <p>新建一份文档，或选择你想继续完善的内容。</p>
            </li>
            <li>
              <span>02</span>
              <h3>提出建议</h3>
              <p>告诉 AI 助手你的想法，也可以在文档里留下评论。</p>
            </li>
            <li>
              <span>03</span>
              <h3>由你决定</h3>
              <p>逐条查看修改，采纳你认可的内容，其余保持原样。</p>
            </li>
          </ol>
          <figure className="shot use-shot">
            <img
              src="assets/preview.png"
              width="2114"
              height="1242"
              alt="在 DeepSeek Harness 中打开 CoSpace：AI 助手提出修改建议，正文标出增删内容，由用户逐条决定是否采纳。"
            />
            <figcaption>
              同一个流程也在 DSH 里：AI 助手提出建议，正文标出修改位置，你逐条决定是否采纳。
            </figcaption>
          </figure>
          <p className="privacy">
            DSH 插件的数据保存在本机 SQLite；浏览器插件的数据保存在浏览器
            IndexedDB。两个入口各自独立。
          </p>
        </section>
      </main>
      <Footer />
    </>
  );
}

export function PrivacyPage() {
  return (
    <>
      <header className="bar">
        <Brand href="../../" icon="../../assets/cospace-icon.svg" />
        <nav aria-label="主导航">
          <a href="../../">返回首页</a>
          <a
            href="https://github.com/hanfang5057-byte/co-space/issues"
            target="_blank"
            rel="noreferrer"
          >
            联系支持
          </a>
        </nav>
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
