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
    readonly why: string;
    readonly use: string;
    readonly install: string;
    readonly github: string;
    readonly cta: string;
    readonly installShort: string;
    readonly menu: string;
  };
  readonly lang: { readonly label: string; readonly aria: string; readonly hreflang: string };
  readonly hero: {
    readonly eyebrow: string;
    readonly volume: string;
    readonly title: ReactNode;
    readonly lead: ReactNode;
    readonly primary: string;
    readonly secondary: string;
    readonly trust: readonly string[];
    readonly proof: {
      readonly label: string;
      readonly index: string;
      readonly title: string;
      readonly meta: string;
      readonly section: string;
      readonly before: string;
      readonly after: string;
      readonly reason: string;
      readonly decision: string;
      readonly decisionIndex: string;
      readonly reject: string;
      readonly accept: string;
    };
  };
  readonly ticker: {
    readonly desktop: readonly string[];
    readonly mobile: readonly string[];
  };
  readonly values: {
    readonly eyebrow: string;
    readonly title: ReactNode;
    readonly intro: string;
    readonly proposal: {
      readonly label: string;
      readonly title: ReactNode;
      readonly body: string;
      readonly flow: readonly [string, string, string];
    };
    readonly diffs: {
      readonly label: string;
      readonly title: string;
      readonly body: string;
      readonly before: string;
      readonly after: string;
    };
    readonly local: {
      readonly label: string;
      readonly title: string;
      readonly body: ReactNode;
      readonly tags: readonly string[];
    };
  };
  readonly demo: {
    readonly eyebrow: string;
    readonly title: string;
    readonly intro: string;
    readonly caption: string;
    readonly meta: string;
    readonly alt: string;
    readonly steps: readonly { readonly title: string; readonly body: ReactNode }[];
  };
  readonly install: {
    readonly eyebrow: string;
    readonly title: string;
    readonly intro: ReactNode;
    readonly dsh: {
      readonly label: string;
      readonly title: ReactNode;
      readonly lead: ReactNode;
      readonly features: readonly string[];
      readonly support: ReactNode;
      readonly nextStep: ReactNode;
    };
    readonly browser: {
      readonly label: string;
      readonly badge: string;
      readonly title: ReactNode;
      readonly lead: ReactNode;
      readonly features: readonly string[];
      readonly install: string;
      readonly edge: string;
      readonly edgeState: string;
      readonly zip: string;
      readonly nextStep: ReactNode;
    };
  };
  readonly faq: {
    readonly eyebrow: string;
    readonly title: string;
    readonly intro: string;
    readonly link: string;
    readonly items: readonly { readonly q: string; readonly shortQ?: string; readonly a: string }[];
  };
  readonly cta: {
    readonly eyebrow: string;
    readonly title: string;
    readonly sub: string;
    readonly primary: string;
    readonly secondary: string;
    readonly trust: readonly string[];
  };
  readonly footer: {
    readonly tagline: string;
    readonly blurb: string;
    readonly groups: readonly {
      readonly title: string;
      readonly links: readonly { readonly label: string; readonly href: string }[];
    }[];
    readonly copyright: string;
    readonly colophon: string;
  };
  readonly copy: { readonly copy: string; readonly copied: string; readonly manual: string };
}

const ZH: SiteCopy = {
  skip: '跳到安装',
  nav: {
    aria: '主导航',
    why: '为什么',
    use: '怎么工作',
    install: '安装',
    github: 'GitHub',
    cta: '免费开始',
    installShort: '安装',
    menu: '打开导航菜单',
  },
  lang: { label: 'EN', aria: '切换到英文页面', hreflang: 'en' },
  hero: {
    eyebrow: 'AI 文档审阅工作台',
    volume: 'VOL. 01',
    title: (
      <>
        AI 起草，
        <br />
        <span>
          你来<em>定稿</em>。
        </span>
      </>
    ),
    lead: (
      <>
        CoSpace 让 AI 只提出修改建议。
        <br className="desktop-break" />
        每一处增删都清晰可见，采纳还是拒绝，由你逐条决定。
      </>
    ),
    primary: '安装 DSH 插件',
    secondary: '安装浏览器扩展',
    trust: ['本地优先', '无需 CoSpace 账号', 'MIT 开源'],
    proof: {
      label: 'AI SUGGESTION',
      index: '014 / 03',
      title: '产品发布复盘',
      meta: 'DRAFT 03   ·   12.13.2026',
      section: '本周进展',
      before: '本周推进了多个项目',
      after: '本周交付 3 个项目，平均提前 2 天',
      reason: '改动理由：把「推进了」变成可验证的结果。',
      decision: 'YOUR DECISION',
      decisionIndex: '1 / 3',
      reject: '保持原文',
      accept: '采纳修改',
    },
  },
  ticker: {
    desktop: ['AI 提议', '你来决定', '没有你的同意，正文不会改变。', '逐条审阅', '采纳或拒绝'],
    mobile: ['AI 提议', '你来决定', '正文不变'],
  },
  values: {
    eyebrow: 'WHY COSPACE   /   01',
    title: (
      <>
        建议不是<em>修改</em>。
        <br />
        定稿权才是。
      </>
    ),
    intro:
      '大多数 AI 工具把「改」当成结果。\nCoSpace 把它变成一次选择：每一条建议都摆在你面前——位置、内容和理由，一清二楚。',
    proposal: {
      label: '01   /   THE PROPOSAL',
      title: (
        <>
          <span>建议</span>
          <span className="neq">≠</span>
          <span>修改</span>
        </>
      ),
      body: '在你说「采纳」之前，正文不会发生任何变化。每条建议都保留位置和版本，不覆盖你的内容。',
      flow: ['提案', '你决定', '正文'],
    },
    diffs: {
      label: '02   /   CLEAR DIFFS',
      title: '每一处，都看得见。',
      body: '删了什么、加了什么、为什么改，逐条摊开。',
      before: '推进了多个项目',
      after: '交付 3 个项目',
    },
    local: {
      label: '03   /   LOCAL-FIRST',
      title: '留在你的环境里。',
      body: (
        <>
          DSH 数据在本机 SQLite，
          <br className="mobile-break" />
          浏览器扩展在 IndexedDB。
          <br />
          无需 CoSpace 账号；CoSpace 不向自己的服务器上传正文。
        </>
      ),
      tags: ['SQLITE', 'INDEXEDDB', 'NO CLOUD STORAGE'],
    },
  },
  demo: {
    eyebrow: 'A LOOK INSIDE   /   02',
    title: '一次审阅，\n三步完成。',
    intro: 'AI 负责提议，你负责决定。\n从初稿到定稿，节奏一直在你手里。',
    caption: '浏览器工作台：AI 建议逐条标出，右侧卡片可直接采纳或拒绝。',
    meta: 'REAL PRODUCT   /   1280 × 800',
    alt: 'CoSpace 浏览器工作台：左侧是文档树，正文用红色删除线和绿色新增文字标出 AI 建议，右侧是带采纳和拒绝按钮的建议卡片，以及一条用户评论。',
    steps: [
      {
        title: '把文档交给 AI',
        body: (
          <>
            在 DSH 对话里引用文档，
            <br className="mobile-break" />
            或在浏览器工作台打开它。
          </>
        ),
      },
      {
        title: '看它提出建议',
        body: (
          <>
            每条修改都标清位置、增删和理由，
            <br className="mobile-break" />
            不直接写入正文。
          </>
        ),
      },
      {
        title: '你来定稿',
        body: (
          <>
            逐条采纳或拒绝。
            <br className="mobile-break" />
            只有你认可的改动，才会进入正文。
          </>
        ),
      },
    ],
  },
  install: {
    eyebrow: 'GET STARTED   /   03',
    title: '两种入口，\n同一种掌控。',
    intro: (
      <>
        在 DSH 里安装插件，
        <br className="mobile-break" />
        或在 Chromium 浏览器中使用。
        <br />
        两个入口的数据各自独立，按你的工作方式选。
      </>
    ),
    dsh: {
      label: 'DSH PLUGIN   /   01',
      title: (
        <>
          把 CoSpace <br className="mobile-break" />
          装进 DSH。
        </>
      ),
      lead: (
        <>
          在 DSH 对话里引用文档，
          <br className="mobile-break" />
          让 AI 提出修改建议，
          <br />
          再由你逐条决定。
        </>
      ),
      features: [
        '建议逐条可见，采纳后才写入正文。',
        '数据保存在本机 SQLite。',
        '无需 CoSpace 账号，开源 MIT。',
      ],
      support: (
        <>
          支持 DSH <code>0.3.0-rc.1</code>–<code>0.3.0-rc.4</code>，后续版本同样可用。
        </>
      ),
      nextStep: '下一步：在 DSH 左侧 Plugins → Add plugin 粘贴命令，安装后从侧栏打开 CoSpace。',
    },
    browser: {
      label: 'BROWSER EXTENSION   /   02',
      badge: 'Chrome 已上架',
      title: (
        <>
          在浏览器里，
          <br className="mobile-break" />
          随时审阅。
        </>
      ),
      lead: (
        <>
          独立的 Chromium 扩展。
          <br className="mobile-break" />
          文档保存在当前浏览器，
          <br />
          不读取你正在看的网页。
        </>
      ),
      features: [
        'AI 建议逐条标出，由你决定。',
        '数据保存在浏览器 IndexedDB。',
        '不读取当前网页；仅在你授权时经本机交给 AI。',
      ],
      install: '从 Chrome 应用商店安装',
      edge: 'Microsoft Edge 应用商店',
      edgeState: '审核中',
      zip: '在 GitHub Releases 下载 ZIP',
      nextStep:
        '下一步：安装后在扩展弹窗按指引连接本机 Companion，AI 才能读取你指定的文档并提出建议。',
    },
  },
  faq: {
    eyebrow: 'QUESTIONS   /   04',
    title: '把疑虑，\n也摊开看。',
    intro: '还有别的问题？去 GitHub 和我们聊聊。',
    link: 'github.com/hanfang5057-byte/co-space',
    items: [
      {
        q: 'AI 会直接改我的文档吗？',
        a: '不会。AI 只能提交修改建议；只有你逐条接受，改动才会写入正文。',
      },
      {
        q: '我的文档存在哪里？',
        a: 'DSH 插件保存在本机 SQLite，浏览器扩展保存在 IndexedDB。CoSpace 不向自己的服务器上传正文，也无需 CoSpace 账号；只有你授权连接并让 AI 处理文档时，相关内容才会经本机交给助手。',
      },
      {
        q: 'DSH 插件和浏览器扩展数据互通吗？',
        shortQ: '两个入口的数据互通吗？',
        a: '不互通。两个入口各有独立的资料库，你可以同时使用，彼此不会混在一起。',
      },
      {
        q: '评论会被 AI 看到吗？',
        a: '评论不会自动发送给助手。当你授权连接并指示 AI 读取或处理文档时，助手可以读取相关评论；第三方 AI 服务也可能按其条款处理这些内容。',
      },
    ],
  },
  cta: {
    eyebrow: 'THE NEXT MOVE IS YOURS   /   05',
    title: '把下一稿，\n交给 CoSpace。',
    sub: 'AI 提议。你定稿。',
    primary: '安装 DSH 插件',
    secondary: '安装浏览器扩展',
    trust: ['本地优先', '无需 CoSpace 账号', 'MIT 开源'],
  },
  footer: {
    tagline: 'AI 提议。你定稿。',
    blurb: '一个把决定权留给你的 AI 文档审阅工作台。',
    groups: [
      {
        title: '产品',
        links: [
          { label: 'DSH 插件', href: '#dsh' },
          { label: '浏览器扩展', href: '#browser-extension' },
          { label: '更新日志', href: 'https://github.com/hanfang5057-byte/co-space/releases' },
        ],
      },
      {
        title: '资源',
        links: [
          { label: 'GitHub', href: 'https://github.com/hanfang5057-byte/co-space' },
          { label: 'npm', href: 'https://www.npmjs.com/package/dsh-plugin-space' },
          { label: '隐私说明', href: '/privacy/browser-extension/' },
        ],
      },
      {
        title: '社区',
        links: [
          { label: '问题反馈', href: 'https://github.com/hanfang5057-byte/co-space/issues' },
          {
            label: 'MIT 许可',
            href: 'https://github.com/hanfang5057-byte/co-space/blob/main/LICENSE',
          },
        ],
      },
    ],
    copyright: 'Copyright 2026 CoSpace · 保留所有权利',
    colophon: 'BUILT FOR PEOPLE WHO STAY IN CHARGE.',
  },
  copy: { copy: '复制', copied: '已复制', manual: '请手动复制' },
};

const EN: SiteCopy = {
  skip: 'Skip to install',
  nav: {
    aria: 'Main navigation',
    why: 'Why',
    use: 'How it works',
    install: 'Install',
    github: 'GitHub',
    cta: 'Start free',
    installShort: 'Install',
    menu: 'Open navigation menu',
  },
  lang: { label: '中文', aria: 'Switch to the Chinese page', hreflang: 'zh-CN' },
  hero: {
    eyebrow: 'AI DOCUMENT REVIEW WORKSPACE',
    volume: 'VOL. 01',
    title: (
      <>
        AI drafts,
        <br />
        <span>
          you <em>decide</em>.
        </span>
      </>
    ),
    lead: (
      <>
        CoSpace lets AI propose edits—nothing more.
        <br className="desktop-break" />
        {'\u00a0'}Every change is clear, and you decide which ones to keep.
      </>
    ),
    primary: 'Install the DSH plugin',
    secondary: 'Install browser extension',
    trust: ['Local-first', 'No CoSpace account', 'Open source (MIT)'],
    proof: {
      label: 'AI SUGGESTION',
      index: '014 / 03',
      title: 'Launch retrospective',
      meta: 'DRAFT 03   ·   12.13.2026',
      section: 'This week',
      before: 'Worked on several projects this week',
      after: 'Shipped 3 projects, 2 days early on average',
      reason: 'Why: turn activity into a verifiable result.',
      decision: 'YOUR DECISION',
      decisionIndex: '1 / 3',
      reject: 'Keep original',
      accept: 'Accept edit',
    },
  },
  ticker: {
    desktop: [
      'AI proposes',
      'You decide',
      'Nothing changes until you say so.',
      'Review each edit',
      'Accept or reject',
    ],
    mobile: ['AI proposes', 'You decide', 'No silent edits'],
  },
  values: {
    eyebrow: 'WHY COSPACE   /   01',
    title: (
      <>
        Advice, not <em>edits</em>.
        <br />
        You decide.
      </>
    ),
    intro:
      'Most AI tools treat the edit as the result.\nCoSpace turns it into a choice: every suggestion sits in front of you—where it lands, what it changes, and why.',
    proposal: {
      label: '01   /   THE PROPOSAL',
      title: (
        <>
          <span>Suggest</span>
          <span className="neq">≠</span>
          <span>edit</span>
        </>
      ),
      body: 'Until you say accept, the document does not change. Every suggestion keeps its place and version—it never overwrites your text.',
      flow: ['Proposal', 'You decide', 'Document'],
    },
    diffs: {
      label: '02   /   CLEAR DIFFS',
      title: 'Every edit, in plain sight.',
      body: 'See what was removed, what was added, and why—line by line.',
      before: 'Worked on several projects',
      after: 'Shipped 3 projects',
    },
    local: {
      label: '03   /   LOCAL-FIRST',
      title: 'It stays in your environment.',
      body: (
        <>
          DSH data stays in local SQLite; <br className="mobile-break" />
          the browser extension uses IndexedDB.
          <br />
          No CoSpace account. CoSpace does not upload documents to its own servers.
        </>
      ),
      tags: ['SQLITE', 'INDEXEDDB', 'NO CLOUD STORAGE'],
    },
  },
  demo: {
    eyebrow: 'A LOOK INSIDE   /   02',
    title: 'One review,\nthree steps.',
    intro: 'AI proposes. You decide.\nFrom first draft to final, you set the pace.',
    caption:
      'The browser workbench marks every suggestion inline; the cards on the right let you accept or reject each one.',
    meta: 'REAL PRODUCT   /   1280 × 800',
    alt: 'The CoSpace browser workbench: a document tree on the left, AI edits marked with red strikethrough and green inserted text, and suggestion cards with accept and reject buttons plus a user comment on the right.',
    steps: [
      {
        title: 'Hand over the document',
        body: (
          <>
            Reference a document in DSH, <br className="mobile-break" />
            or open it in the browser workbench.
          </>
        ),
      },
      {
        title: 'See the suggestion',
        body: (
          <>
            Every change is marked with its place, addition, and reason—
            <br className="mobile-break" />
            before it touches the text.
          </>
        ),
      },
      {
        title: 'You make the final call',
        body: (
          <>
            Accept or reject each suggestion. <br className="mobile-break" />
            Only what you approve enters the document.
          </>
        ),
      },
    ],
  },
  install: {
    eyebrow: 'GET STARTED   /   03',
    title: 'Two entry points.\nOne final say.',
    intro: (
      <>
        Install the plugin in DSH, <br className="mobile-break" />
        or use CoSpace in a Chromium browser.
        <br />
        The two entry points keep separate data, so choose what fits how you work.
      </>
    ),
    dsh: {
      label: 'DSH PLUGIN   /   01',
      title: (
        <>
          Put CoSpace <br className="mobile-break" />
          inside DSH.
        </>
      ),
      lead: (
        <>
          Reference a document in a DSH conversation, <br className="mobile-break" />
          let the assistant suggest edits,
          <br />
          then decide on each one.
        </>
      ),
      features: [
        'Every suggestion is visible; nothing changes until you accept.',
        'Data stays in local SQLite.',
        'No CoSpace account. Open source, MIT.',
      ],
      support: (
        <>
          Supports DSH <code>0.3.0-rc.1</code>–<code>0.3.0-rc.4</code>; later releases work too.
        </>
      ),
      nextStep:
        'Next: open Plugins → Add plugin in DSH, paste the command, then open CoSpace from the sidebar.',
    },
    browser: {
      label: 'BROWSER EXTENSION   /   02',
      badge: 'Available on Chrome',
      title: (
        <>
          Review anytime, <br className="mobile-break" />
          in your browser.
        </>
      ),
      lead: (
        <>
          A standalone Chromium extension. <br className="mobile-break" />
          Documents stay in this browser,
          <br />
          and it never reads the page you're viewing.
        </>
      ),
      features: [
        'Every AI suggestion is marked and yours to decide.',
        'Data stays in browser IndexedDB.',
        'Never reads the current page; shares with AI only when you ask.',
      ],
      install: 'Install from Chrome Web Store',
      edge: 'Microsoft Edge Add-ons',
      edgeState: 'Under review',
      zip: 'Download ZIP from GitHub Releases',
      nextStep:
        'Next: after installing, follow the extension popup to connect the local Companion. AI can then read the documents you choose and suggest edits.',
    },
  },
  faq: {
    eyebrow: 'QUESTIONS   /   04',
    title: 'Questions,\nin plain sight.',
    intro: 'Still curious? Talk to us on GitHub.',
    link: 'github.com/hanfang5057-byte/co-space',
    items: [
      {
        q: 'Will AI change my document directly?',
        a: 'No. AI can only submit suggestions; nothing enters the document until you accept it.',
      },
      {
        q: 'Where are my documents stored?',
        a: 'The DSH plugin keeps documents in local SQLite; the browser extension uses IndexedDB. CoSpace does not upload documents to its own servers, and no CoSpace account is required. Content reaches an assistant only when you authorize a connection and ask it to work on the document.',
      },
      {
        q: 'Do the DSH plugin and browser extension share data?',
        shortQ: 'Do the entry points share data?',
        a: 'No. Each entry point has its own store. You can use both without mixing their data.',
      },
      {
        q: 'Can AI see my comments?',
        a: 'Comments are not sent to the assistant automatically. When you authorize a connection and ask an AI to read or process a document, it can read related comments; a third-party AI service may process that content under its own terms.',
      },
    ],
  },
  cta: {
    eyebrow: 'THE NEXT MOVE IS YOURS   /   05',
    title: 'Your next draft.\nYour final say.',
    sub: 'AI proposes. You decide.',
    primary: 'Install the DSH plugin',
    secondary: 'Install browser extension',
    trust: ['Local-first', 'No CoSpace account', 'Open source (MIT)'],
  },
  footer: {
    tagline: 'AI proposes. You decide.',
    blurb: 'An AI document review workspace that keeps the final say with you.',
    groups: [
      {
        title: 'Product',
        links: [
          { label: 'DSH plugin', href: '#dsh' },
          { label: 'Browser extension', href: '#browser-extension' },
          { label: 'Releases', href: 'https://github.com/hanfang5057-byte/co-space/releases' },
        ],
      },
      {
        title: 'Resources',
        links: [
          { label: 'GitHub', href: 'https://github.com/hanfang5057-byte/co-space' },
          { label: 'npm', href: 'https://www.npmjs.com/package/dsh-plugin-space' },
          { label: 'Privacy notice', href: '/privacy/browser-extension/' },
        ],
      },
      {
        title: 'Community',
        links: [
          { label: 'Issues', href: 'https://github.com/hanfang5057-byte/co-space/issues' },
          {
            label: 'MIT license',
            href: 'https://github.com/hanfang5057-byte/co-space/blob/main/LICENSE',
          },
        ],
      },
    ],
    copyright: 'Copyright 2026 CoSpace · All rights reserved',
    colophon: 'BUILT FOR PEOPLE WHO STAY IN CHARGE.',
  },
  copy: { copy: 'Copy', copied: 'Copied', manual: 'Copy manually' },
};

/** Complete copy for every published language. */
export const SITE_COPY: Record<Lang, SiteCopy> = { zh: ZH, en: EN };
