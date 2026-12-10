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
          <p className="tag">智联文档空间 · CoSpace</p>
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
                <code>dsh plugin add dsh-plugin-space@0.3.1</code>
                <CopyButton command="dsh plugin add dsh-plugin-space@0.3.1" />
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
                  href="https://raw.githubusercontent.com/hanfang5057-byte/co-space/main/market/index.json"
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
              <h3>CoSpace：AI 文档协作</h3>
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
        <h1>CoSpace 浏览器扩展隐私说明 / Privacy Notice</h1>
        <p>
          <a href="#privacy-zh">简体中文</a> · <a href="#privacy-en">English</a>
        </p>
        <article id="privacy-zh" lang="zh-CN">
          <p className="privacy-updated">最后更新：2026 年 12 月 9 日</p>
          <p>
            CoSpace（智联文档空间）是一款本地优先的 AI 文档协作扩展。AI
            助手提出修改建议，由你决定是否采纳。本文说明扩展保存哪些数据、如何连接你配置的 AI
            助手，以及如何删除或备份数据。
          </p>
          <h2>扩展处理的数据</h2>
          <p>
            扩展会在当前 Chrome 用户资料中的 IndexedDB
            保存用户创建或导入的文档，以及文件夹、评论、修改建议、审阅决定、协作偏好和用于安全重试的操作记录。扩展不读取当前网页内容，也不要求
            CoSpace 用户账号。
          </p>
          <h2>数据存储与共享</h2>
          <p>
            审阅资料由 Chrome 保存在本机，不会同步到 CoSpace 托管的审阅服务。扩展申请的{' '}
            <code>nativeMessaging</code> 权限用于连接用户自行安装的 CoSpace MCP Companion。用户在 AI
            助手中发起操作并连接桥接后，AI 助手可通过 MCP 工具读取你指定的 CoSpace
            文档及相关评论，并提交修改建议；扩展不会替你自动采纳或拒绝建议，也不会自动发送评论。
          </p>
          <p>
            当你把文档或评论交给已配置的 AI 助手处理时，该助手或其 AI
            服务可能会依据你的任务处理这些内容。此类处理受你所用 AI 助手和 AI
            服务各自的隐私条款约束；CoSpace 无法控制其保留或使用方式。
          </p>
          <h2>诊断信息</h2>
          <p>
            扩展页面中的诊断记录暂存在当前页面的内存中，并可能显示在本机浏览器开发者控制台。扩展不会自动上传诊断记录；用户主动复制或导出时，记录才会被携出浏览器。记录不应包含文档正文、评论、建议、提示词、凭据或原始异常信息。
          </p>
          <h2>备份、保留与删除</h2>
          <p>
            用户可在扩展设置页导出完整 JSON
            备份。备份包含审阅内容和偏好，文件未加密；用户应自行妥善保管。恢复仅能写入空的 CoSpace
            浏览器资料库，不会覆盖已有资料。单个备份文件上限为 32 MB。
          </p>
          <p>
            资料保留在本机，直到用户清除 Chrome
            扩展数据或移除扩展。扩展卸载或清除浏览器资料可能导致本地数据被删除；重要资料请先导出备份。
          </p>
          <h2>本说明的适用范围</h2>
          <p>
            本说明适用于 CoSpace（智联文档空间）Chrome 扩展及其本机 MCP Companion 桥接。第三方 AI
            助手、AI 服务、Chrome 本身和 Chrome Web Store 的数据处理分别适用其自身政策。
          </p>
          <h2>联系支持</h2>
          <p>
            如需反馈隐私或安全问题，请通过{' '}
            <a href="https://github.com/hanfang5057-byte/co-space/issues">CoSpace GitHub Issues</a>{' '}
            联系项目维护者。请不要在公开 issue 中提交文档、评论、备份文件或凭据。
          </p>
        </article>
        <article id="privacy-en" lang="en">
          <h2>Privacy for the CoSpace Browser Extension</h2>
          <p className="privacy-updated">Last updated: December 9, 2026</p>
          <p>
            CoSpace (智联文档空间) is a local-first workspace for collaborating with an AI assistant
            on documents. The assistant suggests edits; you decide which changes to keep. This
            notice explains what the extension stores, how it connects to an AI assistant you
            configure, and how you can remove or back up your data.
          </p>
          <h3>Data the extension handles</h3>
          <p>
            The extension stores documents you create or import, along with folders, comments,
            suggested edits, review decisions, collaboration preferences, and operation records used
            for safe retries in IndexedDB in your current Chrome profile. It does not read the
            active webpage and does not require a CoSpace account.
          </p>
          <h3>Storage and sharing</h3>
          <p>
            Chrome stores this data locally. It is not synced to a CoSpace-hosted review service.
            The <code>nativeMessaging</code> permission connects to the CoSpace MCP Companion that
            you install on your computer. After you initiate an action in your AI assistant and
            connect the bridge, the assistant can use MCP tools to read the CoSpace documents and
            related comments you specify, then submit suggested edits. The extension never accepts
            or rejects suggestions for you and does not send comments automatically.
          </p>
          <p>
            When you ask an AI assistant to process a document or comment, that assistant or its AI
            service may handle the content to fulfill your request. Its own privacy terms apply to
            that processing; CoSpace cannot control how the service retains or uses the content.
          </p>
          <h3>Diagnostics</h3>
          <p>
            Diagnostic records stay in the current page's memory and may appear in the local browser
            developer console. The extension does not upload them automatically. They leave the
            browser only if you choose to copy or export them. Records are designed to exclude
            document text, comments, suggestions, prompts, credentials, and raw exception details.
          </p>
          <h3>Backups, retention, and deletion</h3>
          <p>
            You can export a complete JSON backup from the extension settings. It includes document
            data and preferences, is not encrypted, and is limited to 32 MB per file. Restore works
            only in an empty CoSpace browser profile and does not overwrite existing data. Keep
            backup files somewhere safe.
          </p>
          <p>
            Data remains in your browser until you clear Chrome extension data or remove the
            extension. Removing the extension or clearing browser data may delete local documents;
            export a backup first if you want to keep them.
          </p>
          <h3>Scope of this notice</h3>
          <p>
            This notice covers the CoSpace Chrome extension and its local MCP Companion bridge.
            Separate privacy terms apply to third-party AI assistants and services, Chrome, and the
            Chrome Web Store.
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
