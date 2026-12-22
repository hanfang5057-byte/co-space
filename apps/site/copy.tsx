/**
 * Marketing copy for the two published pages.
 *
 * The site is rendered twice at build time — `/` in Chinese and `/en/` in
 * English — so every visible string lives here once per language. Keeping the
 * copy out of the components makes a missing translation a type error instead
 * of a silently Chinese sentence on the English page.
 */
import type { ReactNode } from 'react';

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
    readonly slides: readonly [
      { readonly image: string; readonly alt: string; readonly caption: string },
      { readonly image: string; readonly alt: string; readonly caption: string },
      { readonly image: string; readonly alt: string; readonly caption: string },
    ];
    readonly carousel: {
      readonly label: string;
      readonly previous: string;
      readonly next: string;
      readonly goTo: string;
    };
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
    };
    readonly browser: {
      readonly mark: string;
      readonly badge: string;
      readonly title: string;
      readonly lead: string;
      readonly storesLabel: string;
      readonly installLabel: string;
      readonly edgeLabel: string;
      readonly edgeState: string;
      readonly features: readonly string[];
      readonly zipLabel: string;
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
    secondary: '了解浏览器扩展',
    trust: ['本地优先', '无需账号', '开源 MIT'],
    slides: [
      {
        image: '/assets/extension-workbench-zh.png',
        alt: 'CoSpace 浏览器工作台：左侧是文档树，正文用红色删除线和绿色新增文字标出 AI 建议，右侧是带采纳和拒绝按钮的建议卡片，以及一条用户评论。',
        caption: '浏览器工作台：AI 建议逐条标出，右侧卡片可直接采纳或拒绝。',
      },
      {
        image: '/assets/extension-library-zh.png',
        alt: 'CoSpace 浏览器工作台的文档首页：左侧是文件夹与文档树，右侧是新建文档、文件夹入口和最近文档列表。',
        caption: '文档首页：在文件夹和最近文档之间快速开始。',
      },
      {
        image: '/assets/extension-backup-zh.png',
        alt: 'CoSpace 浏览器资料备份对话框：可以下载完整备份，或选择备份文件恢复到空资料库。',
        caption: '数据备份：完整导出与恢复浏览器资料库。',
      },
    ],
    carousel: {
      label: '产品截图',
      previous: '上一张截图',
      next: '下一张截图',
      goTo: '查看截图',
    },
    fullSize: '查看大图',
  },
  install: {
    heading: '选择你的入口',
    sub: '在 DSH 里安装插件，或使用独立的浏览器扩展。两个入口的数据各自独立。',
    dsh: {
      mark: 'DSH 插件',
      title: 'dsh-plugin-space',
      lead: '在 DSH 对话中引用文档，让 AI 助手提出修改建议，再逐条决定是否采纳。',
      steps: [
        <>
          打开 DSH 左侧 <b>Plugins</b>，点 <b>Add plugin</b>。
        </>,
        <>
          粘贴下方命令，安装后从侧栏打开 <b>CoSpace</b>。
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
          支持 DSH <code>0.2.3-alpha.2</code>–<code>0.3.0-rc.1</code>，后续版本同样可用。
        </>
      ),
    },
    browser: {
      mark: '浏览器扩展',
      badge: 'Chrome 应用商店已上架',
      title: 'CoSpace · AI 文档协作',
      lead: '独立的 Chromium 浏览器扩展，文档保存在当前浏览器中。安装后可在扩展内连接本机 Companion，让 AI 助手提出修改建议。',
      storesLabel: '商店安装',
      installLabel: '从 Chrome 应用商店安装',
      edgeLabel: 'Microsoft Edge 应用商店',
      edgeState: '审核中',
      features: [
        '安装后在扩展弹窗中连接本机 Companion。',
        '文档保存在浏览器 IndexedDB，不需要账号。',
        '不读取当前网页，也不会上传文档。',
      ],
      zipLabel: '在 GitHub Releases 下载 ZIP',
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
        DSH 插件的数据保存在本机 SQLite（<code>review.sqlite</code>）；浏览器扩展的数据保存在浏览器
        IndexedDB。两个入口各自独立。
      </>
    ),
  },
  footer: {
    note: 'AI 帮你完善文档，采纳与否由你决定。',
    privacy: '浏览器扩展隐私说明',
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
    slides: [
      {
        image: '/assets/extension-workbench-en.png',
        alt: 'The CoSpace browser workbench: a document tree on the left, AI edits marked with red strikethrough and green inserted text, and suggestion cards with accept and reject buttons plus a user comment on the right.',
        caption:
          'The browser workbench: every AI edit is marked inline, and each card can be accepted or rejected on its own.',
      },
      {
        image: '/assets/extension-library-en.png',
        alt: 'The CoSpace browser workbench home: folders and a document tree on the left, with quick-create actions and a list of recent documents on the right.',
        caption: 'Document home: start quickly from folders and recent documents.',
      },
      {
        image: '/assets/extension-backup-en.png',
        alt: 'The CoSpace browser profile backup dialog: download a full backup or choose a backup file to restore into an empty profile.',
        caption: 'Data backup: export and restore the complete browser profile.',
      },
    ],
    carousel: {
      label: 'Product screenshots',
      previous: 'Previous screenshot',
      next: 'Next screenshot',
      goTo: 'Show screenshot',
    },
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
        <>
          Paste the command below, then open <b>CoSpace</b> from the sidebar.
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
          Supports DSH <code>0.2.3-alpha.2</code>–<code>0.3.0-rc.1</code>; later releases work too.
        </>
      ),
    },
    browser: {
      mark: 'Browser extension',
      badge: 'Available on Chrome Web Store',
      title: 'CoSpace · AI Document Workspace',
      lead: 'A standalone Chromium extension with documents stored in this browser. After installing, connect the local Companion in the extension to let your AI assistant suggest edits.',
      storesLabel: 'Install from a store',
      installLabel: 'Install from Chrome Web Store',
      edgeLabel: 'Microsoft Edge Add-ons',
      edgeState: 'Under review',
      features: [
        'Connect the local Companion from the extension popup after installing.',
        'Documents stay in browser IndexedDB; no account is required.',
        'Does not read the active webpage or upload documents.',
      ],
      zipLabel: 'Download ZIP from GitHub Releases',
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
