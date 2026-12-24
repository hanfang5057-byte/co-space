export const SAMPLE_LANGUAGES = ['zh', 'en'] as const;

export type SampleLanguage = (typeof SAMPLE_LANGUAGES)[number];

export interface SampleSuggestionTemplate {
  quote: string;
  replacement: string;
  explanation: string;
}

export interface SampleDocumentTemplate {
  content: string;
  suggestions: SampleSuggestionTemplate[];
}

const zh: SampleDocumentTemplate = {
  content: `# 认识 CoSpace

CoSpace 是一个与 AI 助手一起审阅文档的工作区。你可以让助手读取指定的文档、创建新文档，或对已有内容提出修改建议。只有你接受后，建议才会写入正文。

## 建议由你决定

助手给出的建议会标明要替换的原文和准备改成的内容。你可以逐条接受或拒绝。接受后，只改变对应的一小段，拒绝不会改动正文。

为了让决定更容易核对，建议会保留它依据的原文版本。如果文档在你处理前已经发生变化，过时的建议会显示冲突，不会悄悄套用到新的文字上。

## 评论由你发起

评论不会自动交给助手。你可以先写下评论，再选择要发送哪些，也可以只让助手审阅正文。发送后，如果结果不明，CoSpace 不会自动重发。

## 文档保存在哪里

CoSpace 可以和 DSH 配合使用。在 DSH 中，文档和审阅记录保存在本机资料中。浏览器扩展使用一份独立的资料，两者不会默认混在一起。`,
  suggestions: [
    {
      quote: '助手给出的建议会标明要替换的原文和准备改成的内容。',
      replacement: '每条建议都会标明要替换的原文和拟改后的内容。',
      explanation: '更紧凑，也不改变原来的意思。',
    },
    {
      quote: '你可以逐条接受或拒绝。',
      replacement: '你可以逐条决定接受还是拒绝。',
      explanation: '把“接受或拒绝”这个决定说得更直接。',
    },
    {
      quote: '为了让决定更容易核对，建议会保留它依据的原文版本。',
      replacement: '为了方便核对，建议会记录它依据的原文版本。',
      explanation: '删去重复的铺垫，保留关键事实。',
    },
    {
      quote: '如果文档在你处理前已经发生变化，过时的建议会显示冲突，不会悄悄套用到新的文字上。',
      replacement:
        '如果你尚未处理，文档就发生了变化，过时的建议会显示冲突，而不会悄悄套用到新文字上。',
      explanation: '把条件和结果按发生顺序写，读起来更清楚。',
    },
    {
      quote: '你可以先写下评论，再选择要发送哪些，也可以只让助手审阅正文。',
      replacement: '你可以先写下评论，再选择要发送哪些。也可以只让助手审阅正文。',
      explanation: '拆成两句，分别说明两种做法。',
    },
    {
      quote: '文档保存在哪里',
      replacement: '文档与资料，都在你手里',
      explanation: '更有宣传感，但不如原标题直接；看你希望的语气。',
    },
    {
      quote: '浏览器扩展使用一份独立的资料，两者不会默认混在一起。',
      replacement: '浏览器扩展使用另一份独立的资料，两边不会默认混用。',
      explanation: '用同一组说法描述两份资料，读起来更顺。',
    },
  ],
};

const en: SampleDocumentTemplate = {
  content: `# Getting to know CoSpace

CoSpace is a workspace for reviewing documents with an AI assistant. You can ask the assistant to read a document you select, create a new one, or suggest changes to existing text. A suggestion changes the document only after you accept it.

## You decide on every suggestion

Each suggestion shows the passage to replace and the wording the assistant proposes. You can accept or reject suggestions one at a time. Accepting changes only that passage; rejecting leaves the text as it was.

Suggestions record the version of the original they are based on, so decisions are easier to check. If the document changes before you decide, an outdated suggestion shows as a conflict instead of being silently applied to new text.

## You choose what to send

Comments are not sent to the assistant automatically. You can write a comment and choose which comments to send, or ask the assistant to review the document text alone. If the outcome of sending is uncertain, CoSpace does not retry automatically.

## Where your documents live

CoSpace works with DSH. In DSH, documents and review history are stored in a local profile. The browser extension uses a separate profile of its own, so the two do not mix by default.`,
  suggestions: [
    {
      quote: 'Each suggestion shows the passage to replace and the wording the assistant proposes.',
      replacement: 'Each suggestion shows the original passage and its proposed replacement.',
      explanation: 'Shorter, with the same meaning.',
    },
    {
      quote: 'You can accept or reject suggestions one at a time.',
      replacement: 'You can accept or reject each suggestion individually.',
      explanation: 'Names the decision without changing its meaning.',
    },
    {
      quote:
        'Suggestions record the version of the original they are based on, so decisions are easier to check.',
      replacement:
        'Each suggestion records the version it was based on, so decisions are easier to check.',
      explanation: 'Cuts filler while keeping the fact.',
    },
    {
      quote:
        'If the document changes before you decide, an outdated suggestion shows as a conflict instead of being silently applied to new text.',
      replacement:
        'If the document changes before you decide, an outdated suggestion is marked as a conflict. It is not silently applied to new text.',
      explanation: 'Splits the condition and the result into separate sentences.',
    },
    {
      quote:
        'You can write a comment and choose which comments to send, or ask the assistant to review the document text alone.',
      replacement:
        'You can write a comment and choose which comments to send. You can also ask the assistant to review the document text alone.',
      explanation: 'Splits the two options into separate sentences.',
    },
    {
      quote: 'Where your documents live',
      replacement: 'Your documents, in your hands',
      explanation:
        'More promotional, but less direct than the original heading; decide which tone fits.',
    },
    {
      quote:
        'The browser extension uses a separate profile of its own, so the two do not mix by default.',
      replacement:
        'The browser extension uses its own separate profile, so the two stay separate by default.',
      explanation: 'Uses one phrase consistently for the two profiles.',
    },
  ],
};

export function sampleDocumentTemplate(language: SampleLanguage): SampleDocumentTemplate {
  return language === 'en' ? en : zh;
}

/** Pick the sample's authored language from the host's selected locale. */
export function sampleLanguageFromLocale(locale: string | null | undefined): SampleLanguage {
  return locale?.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}
