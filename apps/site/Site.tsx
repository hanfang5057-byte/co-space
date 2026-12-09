import { useState } from 'react';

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
        <span className="foot-note">把文档，留在自己的掌控中。</span>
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
          <p className="tag">文档协作空间</p>
          <h1>
            和 AI 一起写，
            <br />
            把决定权留给<em>自己</em>。
          </h1>
          <p className="lead">
            让 Agent 起草、提出修改建议。每一处变化都清晰可见，由你审阅并决定是否接受。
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
            <figcaption>在文档中留下评论，逐条决定是否接受 Agent 的修改。</figcaption>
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
              <p className="card-lead">在 DSH 对话里引用文档、审阅建议、处理评论。</p>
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
                <code>dsh plugin add dsh-plugin-space@0.3.0</code>
                <CopyButton command="dsh plugin add dsh-plugin-space@0.3.0" />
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
                <span className="badge">开发者安装</span>
              </div>
              <h3>CoSpace Browser Extension</h3>
              <p className="card-lead">
                独立的 Chromium 扩展，通过 Native Messaging 为 Agent 提供 MCP
                工具。文档和审阅记录保存在当前浏览器的 IndexedDB。
              </p>
              <ol className="steps">
                <li>
                  从 GitHub 获取项目源码并运行 <code>npm install</code>。
                </li>
                <li>
                  运行 <code>npm run build:browser-extension</code>，在 Chrome
                  扩展页开启开发者模式并加载 <code>apps/browser-extension</code>。
                </li>
                <li>在扩展设置页注册 Native Messaging Host，并连接 MCP 客户端。</li>
              </ol>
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
              <p>告诉 Agent 你的想法，也可以在文档里留下评论。</p>
            </li>
            <li>
              <span>03</span>
              <h3>由你决定</h3>
              <p>逐条查看修改，接受你认可的内容，其余保持原样。</p>
            </li>
          </ol>
          <figure className="shot use-shot">
            <img
              src="assets/preview.png"
              width="2114"
              height="1242"
              alt="在 DeepSeek Harness 中打开 CoSpace：左侧对话提出修改建议，右侧正文用红绿高亮标出增删改，可逐条接受或拒绝。"
            />
            <figcaption>
              同一个流程也在 DSH 里：左侧对话提建议，右侧正文原位标出增删改，你逐条接受或拒绝。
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
        <h1>CoSpace Review 浏览器插件隐私说明</h1>
        <article>
          <p className="privacy-updated">最后更新：2026 年 12 月 8 日</p>
          <p>
            CoSpace Review 是一个本地优先的文档审阅扩展。本文说明扩展保存哪些数据、如何与用户配置的
            Agent 连接，以及用户如何删除或备份数据。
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
            <code>nativeMessaging</code> 权限用于连接用户自行安装的 CoSpace MCP Companion。用户在
            Agent 中发起操作并连接桥接后，Agent 可通过 MCP 工具读取指定的 CoSpace
            文档及相关评论，并提交修改建议；扩展不会替用户自动接受或拒绝建议，也不会自动发送评论。
          </p>
          <p>
            当用户把文档或评论交给已配置的 Agent 处理时，该 Agent 或其 AI
            服务可能会依据用户的任务处理这些内容。此类处理受用户所用 Agent 和 AI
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
            本说明适用于 CoSpace Review Chrome 扩展及其本机 MCP Companion 桥接。第三方 Agent、AI
            服务、Chrome 本身和 Chrome Web Store 的数据处理分别适用其自身政策。
          </p>
          <h2>联系支持</h2>
          <p>
            如需反馈隐私或安全问题，请通过{' '}
            <a href="https://github.com/hanfang5057-byte/co-space/issues">CoSpace GitHub Issues</a>{' '}
            联系项目维护者。请不要在公开 issue 中提交文档、评论、备份文件或凭据。
          </p>
        </article>
      </main>
      <Footer privacy />
    </>
  );
}
