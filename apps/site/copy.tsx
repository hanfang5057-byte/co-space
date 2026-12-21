/**
 * Marketing copy for the two published pages.
 *
 * The site is rendered twice at build time — `/` in Chinese and `/en/` in
 * English — so every visible string lives here once per language. Keeping the
 * copy out of the components makes a missing translation a type error instead
 * of a silently Chinese sentence on the English page.
 */
import type { ReactNode } from 'react';
import type { CompanionDownloads } from './companion-downloads.ts';

/** Languages the site publishes. */
export type Lang = 'zh' | 'en';

/** One language's complete page copy. */
export interface SiteCopy {
  readonly skip: string;
  readonly nav: {
    readonly aria: string;
    readonly install: string;
    readonly use: string;
    readonly github: string;
    readonly cta: string;
  };
  readonly lang: { readonly label: string; readonly aria: string; readonly hreflang: string };
  readonly hero: {
    readonly tag: string;
    readonly title: ReactNode;
    readonly lead: string;
    readonly primary: string;
    readonly secondary: string;
    readonly trust: readonly string[];
    readonly figureAlt: string;
    readonly figureCaption: string;
    readonly fullSize: string;
  };
  readonly install: {
    readonly heading: string;
    readonly sub: string;
    readonly dsh: {
      readonly mark: string;
      readonly title: string;
      readonly lead: string;
      readonly steps: readonly ReactNode[];
      readonly features: readonly string[];
      readonly commandLabel: string;
      readonly supportNote: ReactNode;
      readonly runtimeNote: ReactNode;
      readonly marketNote: ReactNode;
    };
    readonly browser: {
      readonly mark: string;
      readonly badge: string;
      readonly title: string;
      readonly lead: string;
      readonly steps: readonly ReactNode[];
      readonly storesLabel: string;
      readonly chrome: string;
      readonly edge: string;
      readonly available: string;
      readonly pending: string;
      readonly storeNote: string;
      readonly downloadLabel: string;
      readonly extensionVersionLabel: string;
      readonly downloadMeta: string;
      readonly downloadPending: string;
      readonly sourceLink: string;
      readonly guideSummary: string;
      readonly guideHint: string;
      readonly manualHeading: string;
      readonly versionLabel: string;
      readonly manifestLabel: string;
      readonly downloadNote: string;
      readonly pendingNote: string;
      readonly dataNote: string;
    };
  };
  readonly use: {
    readonly heading: string;
    readonly steps: readonly { readonly title: string; readonly body: string }[];
    readonly demoCaption: string;
    readonly demoBefore: string;
    readonly demoAfter: string;
    readonly demoKeep: string;
    readonly demoReject: string;
    readonly privacyNote: ReactNode;
  };
  readonly footer: {
    readonly note: string;
    readonly privacy: string;
    readonly github: string;
    readonly npm: string;
    readonly license: string;
  };
  readonly copy: { readonly copy: string; readonly copied: string; readonly manual: string };
}

const MARKET_INDEX = 'https://cospace.hakov.cn/market/index.json';

/** Operating-system labels shared by the page and the Agent instruction. */
const OS_LABELS: Record<string, string> = { darwin: 'macOS', linux: 'Linux', windows: 'Windows' };

/** Human-readable operating-system name for a manifest value. */
export function osLabel(os: string): string {
  return OS_LABELS[os] ?? os;
}

const ZH: SiteCopy = {
  skip: '跳到安装',
  nav: {
    aria: '主导航',
    install: '下载',
    use: '工作方式',
    github: 'GitHub',
    cta: '安装 DSH 插件',
  },
  lang: { label: 'EN', aria: '切换到英文页面', hreflang: 'en' },
  hero: {
    tag: 'CoSpace',
    title: (
      <>
        和 AI 一起写，
        <br />
        把决定权留给<em>自己</em>。
      </>
    ),
    lead: '让 AI 助手起草并提出修改建议。每一处变化都清晰可见，由你决定是否采纳。',
    primary: '安装 DSH 插件',
    secondary: '了解浏览器插件',
    trust: ['本地优先', '无需账号', '开源 MIT'],
    figureAlt:
      'CoSpace 浏览器工作台：左侧是文档树，正文用红色删除线和绿色新增文字标出 AI 建议，右侧是带采纳和拒绝按钮的建议卡片，以及一条用户评论。',
    figureCaption: '浏览器工作台：AI 建议逐条标出，右侧卡片可直接采纳或拒绝。',
    fullSize: '查看大图',
  },
  install: {
    heading: '选择你的入口',
    sub: '在 DSH 里安装插件，或使用独立的浏览器插件。两个入口的数据各自独立。',
    dsh: {
      mark: 'DSH 插件',
      title: 'dsh-plugin-space',
      lead: '在 DSH 对话中引用文档，让 AI 助手提出修改建议，再逐条决定是否采纳。',
      steps: [
        <>
          打开 DSH 左侧 <b>Plugins</b>，点 <b>Add plugin</b>。
        </>,
        <>输入下方命令中的插件和版本，确认安装后启用。</>,
        <>
          从左侧栏进入 <b>CoSpace</b>。
        </>,
      ],
      features: [
        '修改建议逐条可见，采纳后才写入正文。',
        '评论只在你说发送时才交给助手。',
        '数据保存在本机 SQLite，不需要账号。',
      ],
      commandLabel: '安装命令',
      supportNote: (
        <>
          支持 DSH <code>0.2.3-alpha.2</code> 及以上（已实测 <code>0.2.3-alpha.2</code>–
          <code>0.3.0-rc.1</code>，后续版本同样加载）。从 0.3.x 之前的插件升级时，profile 里固定为{' '}
          <code>^0.1.9</code> 的声明不会解析到 0.3.x，需在该 profile 重新安装：
          <code>dsh plugin --profile &lt;profile&gt; add dsh-plugin-space@0.3.7</code>。
        </>
      ),
      runtimeNote: <>Node.js 24.x（≥24.22.3）或 ≥26.13.1，与宿主引擎范围一致。</>,
      marketNote: (
        <>
          想从市场发现：在 <b>Experimental plugins</b> 开启 <b>Custom plugin indexes</b>，再添加
          <a href={MARKET_INDEX} target="_blank" rel="noreferrer">
            索引源<span aria-hidden="true">&#8599;</span>
          </a>
          。
        </>
      ),
    },
    browser: {
      mark: '浏览器插件',
      badge: 'Chrome 应用商店已上架',
      title: 'CoSpace · AI 文档协作',
      lead: '独立的 Chromium 浏览器扩展。连接本机 Rust Companion 后，你配置的 AI 助手可以读取指定文档并提出修改建议；文档保存在当前浏览器中，扩展不读取当前网页，由你决定是否采纳。',
      steps: [
        <>
          在 Chrome 应用商店安装扩展；Microsoft Edge Add-ons 仍在审核中，可先下载安装包手动加载。
        </>,
        <>展开下面的 Agent 安装指引，复制后交给你的 AI 助手。</>,
        <>助手装好 Companion 并注册桥接后，重启助手，在扩展里做一次只读验收。</>,
      ],
      storesLabel: '商店安装',
      chrome: 'Chrome 应用商店',
      edge: 'Microsoft Edge 加载项',
      available: '前往安装',
      pending: '审核中',
      storeNote:
        'Chrome 应用商店已可直接安装；Microsoft Edge Add-ons 仍在审核中，通过后会换成可直接安装的按钮，期间可先下载安装包手动加载。',
      downloadLabel: '下载扩展安装包',
      extensionVersionLabel: '扩展版本',
      downloadMeta:
        '解压后在 chrome://extensions 打开开发者模式，选择「加载已解压的扩展程序」；Edge 使用 edge://extensions。',
      downloadPending: '本站暂未附带安装包；请从源码构建，或等待商店审核通过。',
      sourceLink: '从源码构建',
      guideSummary: '查看 Agent 安装指引',
      guideHint:
        '把这段发给你的 AI 助手：它会下载对应平台的 Companion、配置 MCP，并注册浏览器桥接。',
      manualHeading: '手动下载 Companion',
      versionLabel: '当前连接器版本',
      manifestLabel: '版本清单',
      downloadNote: '压缩包、skill 和清单来自同一站点；Agent 会先核对 SHA-256，再安装到用户目录。',
      pendingNote: '连接器下载尚未发布：发布后这里会显示各平台的压缩包、大小与 SHA-256。',
      dataNote: '浏览器插件与 DSH 插件使用独立数据，不共享或复制彼此的文档。',
    },
  },
  use: {
    heading: '工作方式',
    steps: [
      { title: '选择文档', body: '新建一份文档，或选择你想继续完善的内容。' },
      { title: '提出建议', body: '告诉 AI 助手你的想法，也可以在文档里留下评论。' },
      { title: '由你决定', body: '逐条查看修改，采纳你认可的内容，其余保持原样。' },
    ],
    demoCaption: '每条建议单独决定：采纳后写入正文，拒绝后原文不变。',
    demoBefore: '本周推进了多个项目',
    demoAfter: '本周交付 3 个项目，平均提前 2 天',
    demoKeep: '保留修改',
    demoReject: '保持原文',
    privacyNote: (
      <>
        DSH 插件的数据保存在本机 SQLite（<code>review.sqlite</code>）；浏览器插件的数据保存在浏览器
        IndexedDB。两个入口各自独立。
      </>
    ),
  },
  footer: {
    note: 'AI 帮你完善文档，采纳与否由你决定。',
    privacy: '浏览器插件隐私说明',
    github: 'GitHub',
    npm: 'npm',
    license: 'MIT',
  },
  copy: { copy: '复制', copied: '已复制', manual: '请手动复制' },
};

const EN: SiteCopy = {
  skip: 'Skip to install',
  nav: {
    aria: 'Main navigation',
    install: 'Download',
    use: 'How it works',
    github: 'GitHub',
    cta: 'Install the DSH plugin',
  },
  lang: { label: '中文', aria: 'Switch to the Chinese page', hreflang: 'zh-CN' },
  hero: {
    tag: 'CoSpace',
    title: (
      <>
        Write with AI,
        <br />
        keep the <em>final say</em>.
      </>
    ),
    lead: 'Let an AI assistant draft and suggest edits. Every change stays visible, and you decide what to keep.',
    primary: 'Install the DSH plugin',
    secondary: 'Explore the browser extension',
    trust: ['Local-first', 'No account', 'Open source (MIT)'],
    figureAlt:
      'The CoSpace browser workbench: a document tree on the left, AI edits marked with red strikethrough and green inserted text, and suggestion cards with accept and reject buttons plus a user comment on the right.',
    figureCaption:
      'The browser workbench: every AI edit is marked inline, and each card can be accepted or rejected on its own.',
    fullSize: 'Open full size',
  },
  install: {
    heading: 'Pick your entry point',
    sub: 'Install the plugin inside DSH, or use the standalone browser extension. Each entry point keeps its own data.',
    dsh: {
      mark: 'DSH plugin',
      title: 'dsh-plugin-space',
      lead: 'Reference documents in a DSH conversation, let the assistant suggest edits, and decide on each one.',
      steps: [
        <>
          Open <b>Plugins</b> in the DSH sidebar and choose <b>Add plugin</b>.
        </>,
        <>Paste the pinned command below, then enable the plugin.</>,
        <>
          Open <b>CoSpace</b> from the sidebar.
        </>,
      ],
      features: [
        'Every suggestion is visible before it touches the document.',
        'Comments reach the assistant only when you send them.',
        'Data stays in local SQLite; no account is required.',
      ],
      commandLabel: 'Install command',
      supportNote: (
        <>
          Requires DSH <code>0.2.3-alpha.2</code> or later (verified on <code>0.2.3-alpha.2</code>–
          <code>0.3.0-rc.1</code>; later releases load as well). Upgrading from a plugin below 0.3.x
          needs a reinstall into that profile, because a pinned <code>^0.1.9</code> never resolves
          to 0.3.x: <code>dsh plugin --profile &lt;profile&gt; add dsh-plugin-space@0.3.7</code>.
        </>
      ),
      runtimeNote: <>Node.js 24.x (≥24.22.3) or ≥26.13.1, matching the host engine range.</>,
      marketNote: (
        <>
          Prefer the market? Enable <b>Custom plugin indexes</b> under <b>Experimental plugins</b>,
          then add the{' '}
          <a href={MARKET_INDEX} target="_blank" rel="noreferrer">
            index source<span aria-hidden="true">&#8599;</span>
          </a>
          .
        </>
      ),
    },
    browser: {
      mark: 'Browser extension',
      badge: 'Available on Chrome Web Store',
      title: 'CoSpace · AI Document Workspace',
      lead: 'A standalone Chromium extension. After you connect the local Rust Companion, your AI assistant can read the documents you choose and propose edits. Documents stay in this browser, the extension never reads the active webpage, and you decide what to keep.',
      steps: [
        <>
          Install from the Chrome Web Store. Microsoft Edge Add-ons is still in review; until it
          clears, download the package and load it manually.
        </>,
        <>Expand the Agent install guide below and send it to your AI assistant.</>,
        <>
          After the assistant installs the Companion and registers the bridge, restart it and run a
          read-only check in the extension.
        </>,
      ],
      storesLabel: 'Install from a store',
      chrome: 'Chrome Web Store',
      edge: 'Microsoft Edge Add-ons',
      available: 'Install',
      pending: 'In review',
      storeNote:
        'The Chrome Web Store listing is live and ready to install. Microsoft Edge Add-ons is still in review and becomes an install button once approved; until then, download the package and load it manually.',
      downloadLabel: 'Download the extension package',
      extensionVersionLabel: 'Extension version',
      downloadMeta:
        'Unzip it, open chrome://extensions, enable Developer mode, and choose “Load unpacked”. On Edge, use edge://extensions.',
      downloadPending:
        'This build does not include the package yet; build it from source, or wait for the store review.',
      sourceLink: 'Build from source',
      guideSummary: 'Show the Agent install guide',
      guideHint:
        'Send this to your AI assistant: it downloads the Companion for your platform, configures MCP, and registers the browser bridge.',
      manualHeading: 'Download the Companion manually',
      versionLabel: 'Current connector version',
      manifestLabel: 'Version manifest',
      downloadNote:
        'The archives, skill, and manifest come from the same site; the Agent verifies each SHA-256 before installing into your home directory.',
      pendingNote:
        'Connector downloads are not published yet. Once they are, this section lists each platform archive with its size and SHA-256.',
      dataNote:
        'The browser extension and the DSH plugin keep separate data; neither copies the other’s documents.',
    },
  },
  use: {
    heading: 'How it works',
    steps: [
      {
        title: 'Choose a document',
        body: 'Start a new document, or pick one you want to improve.',
      },
      {
        title: 'Ask for edits',
        body: 'Tell the assistant what you want, or leave comments in the document.',
      },
      { title: 'You decide', body: 'Review each suggestion and keep only the ones you approve.' },
    ],
    demoCaption:
      'Decide each suggestion on its own: keep it to write the change, or reject it to leave the text untouched.',
    demoBefore: 'Worked on several projects this week',
    demoAfter: 'Shipped 3 projects, 2 days early on average',
    demoKeep: 'Keep edit',
    demoReject: 'Keep original',
    privacyNote: (
      <>
        DSH plugin data lives in local SQLite (<code>review.sqlite</code>); extension data lives in
        the browser’s IndexedDB. The two entry points stay independent.
      </>
    ),
  },
  footer: {
    note: 'AI helps you improve the document; you decide what to keep.',
    privacy: 'Browser extension privacy',
    github: 'GitHub',
    npm: 'npm',
    license: 'MIT',
  },
  copy: { copy: 'Copy', copied: 'Copied', manual: 'Copy manually' },
};

/** Complete copy for every published language. */
export const SITE_COPY: Record<Lang, SiteCopy> = { zh: ZH, en: EN };

/**
 * Copyable instruction the user hands to their Agent for a local install.
 *
 * The manifest URL is the only moving part: versions and archive names come
 * from the published manifest, so this text never pins a platform build.
 */
export function agentInstallInstruction(lang: Lang, downloads: CompanionDownloads): string {
  const platforms = downloads.assets
    .map((asset) => `- ${osLabel(asset.os)} ${asset.arch}: ${asset.file}`)
    .join('\n');
  if (lang === 'en') {
    return [
      'Please install the CoSpace browser connector (Rust Companion) and keep my existing MCP, skills, and browser settings.',
      '',
      `Version manifest: ${downloads.manifestUrl}`,
      '',
      '1. Open the manifest and choose the archive for my operating system and CPU architecture:',
      platforms,
      '2. After downloading, verify the size and sha256 from the manifest, then extract the binary named in the manifest (the .exe on Windows). Stop if verification fails; do not skip it.',
      '3. Install the executable at a stable path under my home directory and add it to PATH (no administrator rights needed), keeping it executable; only change CoSpace-related files.',
      '4. Download SKILL.md from the manifest and install it as a skill named cospace-review.',
      '5. Add a stdio server named cospace-companion with the command `cospace-companion mcp` to my MCP config. Back up the config first and only add the CoSpace entry.',
      '6. Run `cospace-companion install-host --extension-id <ID shown on the extension page>` to register the browser Native Messaging Host; register only CoSpace.',
      '7. When done, tell me which assistant to restart and how to do a read-only check in the browser extension; if any step fails, give me the exact command and the error.',
    ].join('\n');
  }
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
