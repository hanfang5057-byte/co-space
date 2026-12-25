import { classifyLink, type DocumentLinkParser } from './markdown-link.ts';
import { parseImageAssetReference } from '@cospace/adapter-contract';
import MarkdownIt from 'markdown-it';
import type { Env, MarkdownItOptions, Token } from 'markdown-it';
import type {
  ListItem,
  MarkdownSuggestion,
  ProjectionEdit,
  ReviewProjection,
} from './markdown-projection.ts';
import {
  annotateTokens,
  findMatchingMarkdownBracket,
  requiredAt,
  spaceMeta,
} from './markdown-source.ts';
import type { SourceRange, SpaceMeta, SpaceToken, TextRun } from './markdown-source.ts';
import { createReviewProjection, replacementStructure } from './markdown-projection.ts';

export {
  capturePreviewSelection,
  rangeRects,
  readSourceSpans,
  scrollSourceRange,
  sourceRangeToDom,
} from './markdown-dom.ts';

type MarkdownRenderEnv = Env & {
  parseDocumentLink?: DocumentLinkParser;
  assetUrls?: Readonly<Record<string, string>>;
  suggestions?: MarkdownSuggestion[];
  sourceOffset?: number;
  projection?: ReviewProjection;
  deletedEdits?: Set<string>;
  insertedEdits?: Set<string>;
  deletionBlock?: MarkdownSuggestion;
};

type ProjectionRenderEnv = MarkdownRenderEnv & {
  projection: ReviewProjection;
  deletedEdits: Set<string>;
  insertedEdits: Set<string>;
  blockDeletions: Set<string>;
};

const markdown = new MarkdownIt({ html: false, linkify: true, breaks: false });

const deletionAtom = (html: string, env?: Env) => {
  const edit = (env as MarkdownRenderEnv | undefined)?.deletionBlock;
  if (!edit) return html;
  return `<del class="space-src space-suggestion-delete" data-src-from="${edit.from}" data-src-to="${edit.to}" data-suggestion-id="${suggestionId(edit)}">${html}</del>`;
};

markdown.renderer.rules.link_open = (tokens, index, options, env: MarkdownRenderEnv = {}) => {
  const token = tokens[index]!;
  const href = String(token.attrGet('href') ?? '');
  const meta = spaceMeta(token);
  const before = meta.spaceBeforeHtml || '';
  const after = meta.spaceAfterHtml || '';
  if (classifyLink(href, env.parseDocumentLink).kind === 'blocked') return `${before}<a>${after}`;
  return `${before}${markdown.renderer.renderToken(tokens, index, options)}${after}`;
};
const deletedMarkdown = new MarkdownIt({ html: false, linkify: false, breaks: false });

/** Preserve Milkdown's serialized line breaks without enabling arbitrary HTML. */
function allowSafeBreaks(parser: InstanceType<typeof MarkdownIt>) {
  parser.inline.ruler.before('text', 'space_safe_break', (state, silent) => {
    const match = state.src.slice(state.pos).match(/^<br\s*\/?>/i);
    if (!match) return false;
    if (!silent) {
      const token = state.push('html_inline', '', 0);
      token.content = match[0];
    }
    state.pos += match[0].length;
    return true;
  });
  parser.renderer.rules.html_inline = (tokens, index) => {
    const content = requiredAt(tokens, index).content;
    const value = typeof content === 'string' ? content : '';
    return /^<br\s*\/?>$/i.test(value) ? '<br>' : escapeHtml(value);
  };
}

allowSafeBreaks(markdown);

allowSafeBreaks(deletedMarkdown);

markdown.core.ruler.after('inline', 'space_task_list', (state) => {
  for (let index = 2; index < state.tokens.length; index += 1) {
    const token = requiredAt(state.tokens, index) as SpaceToken;
    if (
      token.type !== 'inline' ||
      requiredAt(state.tokens, index - 2).type !== 'list_item_open' ||
      requiredAt(state.tokens, index - 1).type !== 'paragraph_open'
    )
      continue;
    const first = token.children?.[0] as SpaceToken | undefined;
    const task = first?.type === 'text' ? first.content.match(/^\[([ xX])\][ \t]+/) : null;
    if (!first || !task) continue;
    const checkbox = new state.Token('space_task_checkbox', 'input', 0) as SpaceToken;
    checkbox.meta = { spaceTaskChecked: task[1]?.toLowerCase() === 'x' };
    requiredAt(state.tokens, index - 2).attrJoin('class', 'task-list-item');
    first.content = first.content.slice(task[0].length);
    token.children?.unshift(checkbox);
  }
});

deletedMarkdown.renderer.rules.link_open = () => '';

deletedMarkdown.renderer.rules.link_close = () => '';

const defaultDeletedImageRenderer = deletedMarkdown.renderer.rules.image!;
deletedMarkdown.renderer.rules.image = (tokens, index, options, env) => {
  const token = requiredAt(tokens, index);
  const src = token.attrGet('src');
  if (typeof src === 'string' && parseImageAssetReference(src)) {
    const resolved = (env as MarkdownRenderEnv | undefined)?.assetUrls?.[src];
    if (!resolved) return imagePlaceholder(String(token.content || '').trim());
    token.attrSet('src', resolved);
  }
  return defaultDeletedImageRenderer(tokens, index, options, env, deletedMarkdown.renderer);
};

markdown.renderer.rules.space_task_checkbox = (
  tokens: Token[],
  index: number,
  _options: Required<MarkdownItOptions>,
  env?: Env,
) => {
  const checked = spaceMeta(requiredAt(tokens, index)).spaceTaskChecked;
  return deletionAtom(
    `<input class="space-task-checkbox" type="checkbox" disabled${checked ? ' checked' : ''}>`,
    env,
  );
};

markdown.renderer.rules.hr = (tokens, index, options, env) => {
  const token = requiredAt(tokens, index);
  const trailing = token.block ? '\n' : '';
  return (
    deletionAtom(`${markdown.renderer.renderToken(tokens, index, options).trim()}`, env) + trailing
  );
};

markdown.renderer.rules.hardbreak = (tokens, index, options, env) =>
  deletionAtom(markdown.renderer.renderToken(tokens, index, options).trim(), env) + '\n';

const clamp = (value: number, minimum: number, maximum: number) =>
  Math.max(minimum, Math.min(maximum, value));

const htmlEscapes: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
};

const escapeHtml = (value: unknown) =>
  String(value).replace(/[&<>"]/g, (character) => htmlEscapes[character] ?? character);

function imagePlaceholder(alt: string): string {
  return `<span class="space-image-placeholder" role="img" aria-label="${escapeHtml(alt)}">${escapeHtml(alt)}</span>`;
}

const defaultImageRenderer = markdown.renderer.rules.image!;
markdown.renderer.rules.image = (tokens, index, options, env, self) => {
  const token = requiredAt(tokens, index);
  const src = token.attrGet('src');
  if (typeof src === 'string' && parseImageAssetReference(src)) {
    const resolved = (env as MarkdownRenderEnv | undefined)?.assetUrls?.[src];
    if (!resolved) {
      const alt = String(token.content || '').trim();
      return deletionAtom(imagePlaceholder(alt), env);
    }
    token.attrSet('src', resolved);
  }
  return deletionAtom(defaultImageRenderer(tokens, index, options, env, self), env);
};

const inlineMarkdown = (value: string) =>
  markdown.renderInline(String(value)).replace(/\n/g, '<br>');

const insertedText = (item: MarkdownSuggestion, mode: 'markdown' | 'code' = 'markdown') =>
  `<ins class="space-suggestion-insert" data-suggestion-id="${escapeHtml(item.id)}">${mode === 'code' ? escapeHtml(item.replacement) : inlineMarkdown(item.replacement)}</ins>`;

markdown.renderer.rules.text = (
  tokens: Token[],
  index: number,
  _options: Required<MarkdownItOptions>,
  rawEnv?: Env,
) => {
  const token = requiredAt(tokens, index) as SpaceToken;
  const env = rawEnv as MarkdownRenderEnv | undefined;
  if (!env) return escapeHtml(token.content);
  if (env.projection) {
    return (
      (token.meta?.spaceBeforeHtml || '') +
      renderProjectedTextRun(
        token.meta?.spaceRuns || [],
        token.content,
        env as ProjectionRenderEnv,
      ) +
      (token.meta?.spaceAfterHtml || '')
    );
  }
  const runs = token.meta?.spaceRuns;
  const before = token.meta?.spaceBeforeHtml || '';
  const rendered = runs?.length
    ? runs.map((run) => renderTextRun(run, env.suggestions ?? [], env.sourceOffset || 0)).join('')
    : escapeHtml(token.content);
  return before + rendered + (token.meta?.spaceAfterHtml || '');
};

const blockOpenTypes = [
  'blockquote_open',
  'bullet_list_open',
  'ordered_list_open',
  'list_item_open',
  'heading_open',
  'paragraph_open',
  'table_open',
  'thead_open',
  'tbody_open',
  'tr_open',
  'th_open',
  'td_open',
];

const blockCloseTypes = [
  'blockquote_close',
  'bullet_list_close',
  'ordered_list_close',
  'list_item_close',
  'heading_close',
  'paragraph_close',
  'table_close',
  'thead_close',
  'tbody_close',
  'tr_close',
  'th_close',
  'td_close',
];

for (const type of blockOpenTypes) {
  markdown.renderer.rules[type] = (tokens, index, options) =>
    (requiredAt(tokens, index).meta?.spaceBeforeHtml || '') +
    markdown.renderer.renderToken(tokens, index, options) +
    (requiredAt(tokens, index).meta?.spaceAfterHtml || '');
}

for (const type of blockCloseTypes) {
  markdown.renderer.rules[type] = (tokens, index, options) =>
    (requiredAt(tokens, index).meta?.spaceAfterHtml || '') +
    markdown.renderer.renderToken(tokens, index, options);
}

function renderTextRun(run: TextRun, suggestions: MarkdownSuggestion[], sourceOffset = 0) {
  return renderSourceSegments(run.text, run.from, suggestions, {
    sourceEnd: run.to,
    mode: 'markdown',
    showDeletedWhitespace: true,
    sourceOffset,
  });
}

/**
 * Markdown treats a bare ordered marker as an empty list followed by a new
 * block. In review documents this commonly happens when an agent emits `5.`
 * and the suggested text on the next line. Join that immediate block into the
 * empty item at the token level, so the source and accepted document render the
 * same structure without rewriting any Markdown or source offsets.
 */
function joinEmptyOrderedListWithFollowingBlock(tokens: Token[]) {
  let index = 0;
  while (index < tokens.length) {
    if (requiredAt(tokens, index).type !== 'ordered_list_open') {
      index += 1;
      continue;
    }
    const closeIndex = pairTokenBlocks(tokens).get(index);
    if (closeIndex === undefined || tokens[closeIndex - 1]?.type !== 'list_item_close') {
      index += 1;
      continue;
    }
    const emptyItemClose = closeIndex - 1;
    const emptyItemOpen = tokens.findLastIndex(
      (token, position) => position < emptyItemClose && token.type === 'list_item_open',
    );
    if (emptyItemOpen < index) {
      index = closeIndex + 1;
      continue;
    }
    // markdown-it represents an empty list item with an empty paragraph. Only
    // join it when that is the item's entire content; preserve any real blocks.
    const emptyItemContent = tokens.slice(emptyItemOpen + 1, emptyItemClose);
    const isEmptyItem =
      emptyItemContent.length === 0 ||
      (emptyItemContent.length === 3 &&
        requiredAt(emptyItemContent, 0).type === 'paragraph_open' &&
        requiredAt(emptyItemContent, 1).type === 'inline' &&
        !requiredAt(emptyItemContent, 1).content &&
        requiredAt(emptyItemContent, 2).type === 'paragraph_close');
    if (!isEmptyItem) {
      index = closeIndex + 1;
      continue;
    }
    const following = tokens[closeIndex + 1];
    if (!following) break;
    const list = requiredAt(tokens, index);
    // Blank lines create a gap in source line maps without adding tokens, so
    // adjacent parsed blocks can still have non-equal map boundaries.
    if (!list.map || !following?.map || following.map[0] < list.map[1]) {
      index = closeIndex + 1;
      continue;
    }
    if (following.type === 'paragraph_open') {
      const paragraphClose = tokens.findIndex(
        (token, position) => position > closeIndex + 1 && token.type === 'paragraph_close',
      );
      const followingInline = tokens
        .slice(closeIndex + 1, paragraphClose)
        .find((token) => token.type === 'inline');
      if (paragraphClose < 0 || !followingInline) {
        index = closeIndex + 1;
        continue;
      }
      const paragraphOpen = { ...following, map: null, hidden: true };
      const paragraphCloseToken = {
        ...requiredAt(tokens, paragraphClose),
        map: null,
        hidden: true,
      };
      tokens.splice(
        emptyItemClose,
        0,
        paragraphOpen as Token,
        followingInline,
        paragraphCloseToken as Token,
      );
      tokens.splice(closeIndex + 4, paragraphClose - closeIndex);
      index = emptyItemClose + 3;
    } else if (following.type === 'bullet_list_open' || following.type === 'ordered_list_open') {
      const followingCloseType =
        following.type === 'bullet_list_open' ? 'bullet_list_close' : 'ordered_list_close';
      const nextListClose = pairTokenBlocks(tokens).get(closeIndex + 1);
      if (nextListClose === undefined || tokens[nextListClose]?.type !== followingCloseType) {
        index = closeIndex + 1;
        continue;
      }
      const nextBlock = tokens.slice(closeIndex + 1, nextListClose + 1);
      const nextInline = nextBlock.find((token) => token.type === 'inline');
      const paragraphOpen = nextBlock.find((token) => token.type === 'paragraph_open');
      const paragraphCloseToken = nextBlock.find((token) => token.type === 'paragraph_close');
      if (!nextInline || !paragraphOpen || !paragraphCloseToken) {
        index = closeIndex + 1;
        continue;
      }
      tokens.splice(
        emptyItemClose,
        0,
        { ...paragraphOpen, map: null, hidden: true } as Token,
        nextInline,
        { ...paragraphCloseToken, map: null, hidden: true } as Token,
      );
      tokens.splice(closeIndex + 4, nextListClose - closeIndex);
      index = emptyItemClose + 3;
    } else index = closeIndex + 1;
  }
}

function projectedDeletion(
  edit: MarkdownSuggestion,
  mode: 'code' | 'markdown',
  env: MarkdownRenderEnv,
): string {
  const content =
    edit.expected && !edit.expected.trim()
      ? sourceTextForDisplay(edit.expected)
      : mode === 'code'
        ? escapeHtml(edit.expected)
        : deletedMarkdown.renderInline(edit.expected, { assetUrls: env.assetUrls });
  return `<del class="space-src space-suggestion-delete" data-src-from="${edit.from}" data-src-to="${edit.to}" data-suggestion-id="${suggestionId(edit)}">${content}</del>`;
}

function renderProjectedTextRun(
  runs: TextRun[],
  fallbackText: string,
  env: ProjectionRenderEnv,
): string {
  if (!runs.length) return escapeHtml(fallbackText);
  return runs
    .map((run) => renderProjectedSourceSegments(run.text, run.from, env, 'markdown', run.to))
    .join('');
}

function placeProjectionFallbacks(tokens: Token[], projection: ReviewProjection): void {
  const ranges = tokenSourceRanges(tokens);
  const closeByOpen = pairTokenBlocks(tokens);
  for (const edit of projection.edits) {
    if (edit.projectedKind === 'table-row') {
      if (
        attachInsertedTableRows(tokens, projection.source, edit, edit.tableRows ?? [], closeByOpen)
      )
        continue;
    }
    if (edit.projectedKind === 'ordered-list-item') {
      if (attachOrderedListItemSuggestion(tokens, projection.source, edit)) continue;
    }
    if (
      !edit.replacement ||
      ranges.some((range) => edit.previewFrom < range.to && edit.previewTo > range.from)
    )
      continue;
    const deleted = edit.expected
      ? `<del class="space-src space-suggestion-delete" data-src-from="${edit.from}" data-src-to="${edit.to}" data-suggestion-id="${suggestionId(edit)}">${sourceTextForDisplay(edit.expected)}</del>`
      : '';
    const inserted = `<ins class="space-suggestion-insert space-suggestion-source-insert" data-suggestion-id="${suggestionId(edit)}">${sourceTextForDisplay(edit.replacement)}</ins>`;
    const markup = deleted + inserted;
    const inlineIndex = tokens.findIndex(
      (token) =>
        token.type === 'inline' &&
        tokenContains(token, { from: edit.previewFrom, to: edit.previewTo }),
    );
    const targetIndex =
      inlineIndex >= 0 ? inlineIndex : tokens.findIndex((token) => token.type === 'inline');
    if (targetIndex < 0) continue;
    const target = requiredAt(tokens, targetIndex);
    const mappedChildren = ((target.children || []) as SpaceToken[]).flatMap((child, index) => {
      const meta = spaceMeta(child);
      const childRanges = meta.spaceRuns || (meta.spaceSrc ? [meta.spaceSrc] : []);
      return child.type === 'text' && childRanges.length
        ? [{ child, index, ranges: childRanges }]
        : [];
    });
    const next = mappedChildren.find((entry) =>
      entry.ranges.some((range) => range.from >= edit.previewFrom),
    );
    const previous = mappedChildren
      .filter((entry) => entry.ranges.some((range) => range.to <= edit.previewFrom))
      .at(-1);
    const anchor = next?.child || previous?.child;
    if (anchor) {
      const edge = next ? 'spaceBeforeHtml' : 'spaceAfterHtml';
      anchor.meta = { ...(anchor.meta || {}), [edge]: `${anchor.meta?.[edge] || ''}${markup}` };
      continue;
    }
    const block = tokens[targetIndex + 1]?.type?.endsWith('_close')
      ? tokens[targetIndex + 1]
      : tokens[targetIndex - 1]?.type?.endsWith('_open')
        ? tokens[targetIndex - 1]
        : null;
    if (block)
      block.meta = {
        ...(block.meta || {}),
        spaceAfterHtml: `${block.meta?.spaceAfterHtml || ''}${markup}`,
      };
  }
}

function attachOrderedListItemSuggestion(
  tokens: Token[],
  source: string,
  edit: ProjectionEdit,
): boolean {
  const marker = source.slice(0, edit.from).match(/(?:^|\n)[ \t]*(\d+[.)])[ \t]*(?:\r?\n[ \t]*)*$/);
  if (!marker) return false;
  const markerLineStart = (marker.index ?? 0) + (marker[0].startsWith('\n') ? 1 : 0);
  const line = source.slice(0, markerLineStart).split(/\r?\n/).length - 1;
  const itemOpen = tokens.findIndex(
    (token) =>
      token.type === 'list_item_open' &&
      token.map?.[0] === line &&
      tokens.slice(0, tokens.indexOf(token)).some((parent) => parent.type === 'ordered_list_open'),
  );
  if (itemOpen < 0) return false;
  const html = `<ins class="space-suggestion-insert" data-suggestion-id="${suggestionId(edit)}">${inlineMarkdown(edit.displayText || '')}</ins>`;
  requiredAt(tokens, itemOpen).meta = {
    ...(requiredAt(tokens, itemOpen).meta || {}),
    spaceAfterHtml: html,
  };
  return true;
}

function attachInsertedTableRows(
  tokens: Token[],
  source: string,
  item: MarkdownSuggestion & Partial<ProjectionEdit>,
  rows: string[][],
  closeByOpen = pairTokenBlocks(tokens),
): boolean {
  // Parsed table ranges are measured in the projected source when pending
  // replacements have already changed its length. Keep the original `from`
  // for DOM/source anchors, but match table blocks using the projection offset.
  const position = item.previewFrom ?? item.from;
  let tableOpenIndex = -1;
  let bestDistance = Infinity;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = requiredAt(tokens, index);
    if (token.type !== 'table_open') continue;
    const range = spaceMeta(token).spaceBlockRange;
    if (!range) continue;
    let distance;
    if (position >= range.from && position <= range.to) distance = 0;
    else if (position < range.from && !source.slice(position, range.from).trim())
      distance = range.from - position;
    else if (position > range.to && !source.slice(range.to, position).trim())
      distance = position - range.to;
    else continue;
    if (distance < bestDistance) {
      tableOpenIndex = index;
      bestDistance = distance;
    }
  }
  if (tableOpenIndex < 0) return false;
  const tableCloseIndex = closeByOpen.get(tableOpenIndex);
  if (tableCloseIndex === undefined) return false;
  const markup = tableInsertionMarkup(rows, item);
  const nextDataRow = tokens.findIndex(
    (token, index) =>
      index > tableOpenIndex &&
      index < tableCloseIndex &&
      token.type === 'tr_open' &&
      (spaceMeta(token).spaceBlockRange?.from ?? -1) >= position,
  );
  if (nextDataRow >= 0) {
    const token = requiredAt(tokens, nextDataRow);
    token.meta = {
      ...(token.meta || {}),
      spaceBeforeHtml: `${token.meta?.spaceBeforeHtml || ''}${markup}`,
    };
  } else {
    const token = requiredAt(tokens, tableCloseIndex);
    token.meta = {
      ...(token.meta || {}),
      spaceAfterHtml: `${token.meta?.spaceAfterHtml || ''}${markup}`,
    };
  }
  return true;
}

function renderDeletedMarkdownBlock(edit: MarkdownSuggestion, env: MarkdownRenderEnv): string {
  const tokens = markdown.parse(edit.expected, {});
  annotateTokens(tokens, edit.expected, markdown.utils.unescapeAll);
  const deletion = { ...edit, from: 0, to: edit.expected.length, replacement: '' };
  const html = markdown.renderer.render(tokens, markdown.options, {
    suggestions: [deletion],
    sourceOffset: edit.from,
    assetUrls: env.assetUrls,
    parseDocumentLink: env.parseDocumentLink,
    deletionBlock: edit,
  });
  // Images, thematic breaks and other Markdown atoms have no text run to carry
  // the deletion marker. Keep the marker and its source range around the whole
  // rendered atom instead of dropping the suggestion from the review surface.
  if (!html.trim()) {
    return `<p><del class="space-src space-suggestion-delete" data-src-from="${edit.from}" data-src-to="${edit.to}" data-suggestion-id="${suggestionId(edit)}">${sourceTextForDisplay(edit.expected)}</del></p>`;
  }
  return html.includes(`data-suggestion-id="${suggestionId(edit)}"`)
    ? html
    : `<del class="space-src space-suggestion-delete" data-src-from="${edit.from}" data-src-to="${edit.to}" data-suggestion-id="${suggestionId(edit)}">${html}</del>`;
}

/**
 * A suggestion that removes an entire source block (a paragraph, heading, list
 * item and so on) cannot be drawn inline: the projected source no longer has
 * text to anchor it to. Detect those edits from the original block ranges so
 * they can be rendered as a standalone deleted block instead of leaking into
 * the next block's text.
 */
function trimBlockRange(range: SourceRange | undefined, source: string): SourceRange | undefined {
  if (!range) return undefined;
  let to = range.to;
  while (to > range.from && /\s/.test(source[to - 1]!)) to -= 1;
  return { from: range.from, to };
}

function sourceBlockRanges(tokens: Token[], source: string): SourceRange[] {
  return tokens.flatMap((token) => {
    if (token.type === 'inline') return [];
    const range = trimBlockRange(spaceMeta(token).spaceBlockRange, source);
    return range ? [range] : [];
  });
}

function isWholeBlockDeletion(edit: ProjectionEdit, blockRanges: SourceRange[]): boolean {
  if (!edit.expected || edit.replacement) return false;
  return blockRanges.some((range) => edit.from <= range.from && edit.to >= range.to);
}

interface NestedDeletedBlock {
  parentType: string;
  blockType: string;
  openIndices: number[];
  closeIndex: number;
}

function nestedDeletedBlock(
  tokens: Token[],
  source: string,
  edit: ProjectionEdit,
): NestedDeletedBlock | null {
  const closeByOpen = pairTokenBlocks(tokens);
  const parents = new Map<number, number>();
  const covered: number[] = [];
  const stack: number[] = [];
  for (const [index, token] of tokens.entries()) {
    if (token.nesting === 1) {
      const parent = stack.at(-1);
      if (parent !== undefined) parents.set(index, parent);
      const range = trimBlockRange(spaceMeta(token).spaceBlockRange, source);
      if (range && edit.from <= range.from && edit.to >= range.to) covered.push(index);
      stack.push(index);
    } else if (token.nesting === -1) {
      stack.pop();
    }
  }
  const outermost = covered.filter((index) => {
    for (let parent = parents.get(index); parent !== undefined; parent = parents.get(parent)) {
      if (covered.includes(parent)) return false;
    }
    return true;
  });
  if (!outermost.length) return null;
  const parentIndex = parents.get(outermost[0]!);
  if (parentIndex === undefined) return null;
  if (outermost.some((index) => parents.get(index) !== parentIndex)) return null;
  const blockType = requiredAt(tokens, outermost[0]!).type;
  const closeIndex = closeByOpen.get(outermost.at(-1)!);
  if (closeIndex === undefined) return null;
  const parent = requiredAt(tokens, parentIndex);
  if (outermost.some((index) => requiredAt(tokens, index).type !== blockType)) return null;
  const survivingSibling = tokens.some(
    (token, index) =>
      index > outermost[0]! &&
      index < closeIndex &&
      token.type === blockType &&
      token.nesting === 1 &&
      token.level === parent.level + 1 &&
      !outermost.includes(index),
  );
  if (survivingSibling) return null;
  return {
    parentType: parent.type,
    blockType,
    openIndices: outermost,
    closeIndex,
  };
}

function appendSpaceHtml(
  token: Token,
  edge: 'spaceBeforeHtml' | 'spaceAfterHtml',
  html: string,
): void {
  const meta = spaceMeta(token);
  token.meta = { ...(token.meta || {}), [edge]: `${meta[edge] || ''}${html}` };
}

function findPointContainer(tokens: Token[], point: number): number {
  let container = -1;
  let level = -1;
  for (const [index, token] of tokens.entries()) {
    if (token.nesting !== 1) continue;
    const range = spaceMeta(token).spaceBlockRange;
    if (!range || point < range.from || point > range.to) continue;
    if (token.level < level) continue;
    container = index;
    level = token.level;
  }
  return container;
}

function findProjectedContainer(tokens: Token[], type: string, point: number): number {
  let container = -1;
  let span = Infinity;
  for (const [index, token] of tokens.entries()) {
    if (token.type !== type) continue;
    const range = spaceMeta(token).spaceBlockRange;
    if (!range || point < range.from || point > range.to) continue;
    const length = range.to - range.from;
    if (length < span) {
      container = index;
      span = length;
    }
  }
  return container;
}

function renderDeletedBlockFragment(
  block: NestedDeletedBlock,
  sourceTokens: Token[],
  edit: ProjectionEdit,
  env: MarkdownRenderEnv,
): string {
  for (const openIndex of block.openIndices) {
    requiredAt(sourceTokens, openIndex).attrJoin('class', 'space-suggestion-delete-block');
  }
  return markdown.renderer.render(
    sourceTokens.slice(requiredAt(block.openIndices, 0), block.closeIndex + 1),
    markdown.options,
    {
      suggestions: [edit],
      assetUrls: env.assetUrls,
      parseDocumentLink: env.parseDocumentLink,
      deletionBlock: edit,
    },
  );
}

function attachNestedBlockDeletion(
  tokens: Token[],
  sourceTokens: Token[],
  source: string,
  edit: ProjectionEdit,
  env: MarkdownRenderEnv,
): boolean {
  const block = nestedDeletedBlock(sourceTokens, source, edit);
  if (!block) return false;
  const containerIndex = findProjectedContainer(tokens, block.parentType, edit.previewFrom);
  if (containerIndex < 0) return false;
  const closeByOpen = pairTokenBlocks(tokens);
  const containerClose = closeByOpen.get(containerIndex);
  if (containerClose === undefined) return false;
  const container = requiredAt(tokens, containerIndex);
  const nextSibling = tokens.findIndex(
    (token, index) =>
      index > containerIndex &&
      index < containerClose &&
      token.nesting === 1 &&
      token.type === block.blockType &&
      token.level === container.level + 1 &&
      Number.isInteger(spaceMeta(token).spaceBlockRange?.from) &&
      (spaceMeta(token).spaceBlockRange?.from ?? -1) >= edit.previewFrom,
  );
  const fragment = renderDeletedBlockFragment(block, sourceTokens, edit, env);
  if (nextSibling >= 0) {
    appendSpaceHtml(requiredAt(tokens, nextSibling), 'spaceBeforeHtml', fragment);
  } else {
    appendSpaceHtml(requiredAt(tokens, containerClose), 'spaceAfterHtml', fragment);
  }
  return true;
}

function attachDeletionInInline(
  tokens: Token[],
  inlineIndex: number,
  source: string,
  point: number,
  markup: string,
): boolean {
  const inline = requiredAt(tokens, inlineIndex) as SpaceToken;
  const children = (inline.children || []) as SpaceToken[];
  for (const child of children) {
    if (child.type !== 'link_open') continue;
    const open = spaceMeta(child).spaceLinkOpen;
    if (open === undefined || !Number.isInteger(open) || open < 0) continue;
    const close = findMatchingMarkdownBracket(source, open);
    if (close < 0 || point <= open || point > close) continue;
    appendSpaceHtml(child, 'spaceAfterHtml', markup);
    return true;
  }
  const mappedChildren = children.flatMap((child) => {
    const meta = spaceMeta(child);
    const ranges = meta.spaceRuns || (meta.spaceSrc ? [meta.spaceSrc] : []);
    return child.type === 'text' && ranges.length ? [{ child, ranges }] : [];
  });
  const next = mappedChildren.find((entry) => entry.ranges.some((range) => range.from >= point));
  if (next) {
    appendSpaceHtml(next.child, 'spaceBeforeHtml', markup);
    return true;
  }
  const previous = mappedChildren
    .filter((entry) => entry.ranges.some((range) => range.to <= point))
    .at(-1);
  if (previous) {
    appendSpaceHtml(previous.child, 'spaceAfterHtml', markup);
    return true;
  }
  return false;
}

function markdownTableCellIndex(source: string, point: number): number {
  let rowStart = source.lastIndexOf('\n', point - 1) + 1;
  let rowEnd = source.indexOf('\n', point);
  if (rowEnd < 0) rowEnd = source.length;
  while (rowStart < rowEnd && /[ \t]/.test(source[rowStart]!)) rowStart += 1;
  const startsWithPipe = source[rowStart] === '|';
  let cell = 0;
  let codeTicks = 0;
  for (let index = rowStart; index < point && index < rowEnd; index += 1) {
    if (source[index] === '\\') {
      index += 1;
      continue;
    }
    if (source[index] === '`') {
      let end = index;
      while (source[end + 1] === '`') end += 1;
      const run = end - index + 1;
      if (!codeTicks) codeTicks = run;
      else if (codeTicks === run) codeTicks = 0;
      index = end;
      continue;
    }
    if (codeTicks) continue;
    if (source[index] === '|') cell += 1;
  }
  return Math.max(0, cell - (startsWithPipe ? 1 : 0));
}

function attachDeletionInContainer(
  tokens: Token[],
  source: string,
  containerIndex: number,
  closeByOpen: Map<number, number>,
  edit: ProjectionEdit,
  markup: string,
): boolean {
  const closeIndex = closeByOpen.get(containerIndex);
  if (closeIndex === undefined) return false;
  const inlineIndex = tokens
    .slice(containerIndex + 1, closeIndex)
    .findIndex((token) => token.type === 'inline');
  if (
    inlineIndex >= 0 &&
    attachDeletionInInline(
      tokens,
      containerIndex + 1 + inlineIndex,
      source,
      edit.previewFrom,
      markup,
    )
  )
    return true;
  appendSpaceHtml(requiredAt(tokens, closeIndex), 'spaceAfterHtml', markup);
  return true;
}

function attachDeletionAtPoint(
  tokens: Token[],
  source: string,
  edit: ProjectionEdit,
  markup: string,
): boolean {
  const closeByOpen = pairTokenBlocks(tokens);
  const containerIndex = findPointContainer(tokens, edit.previewFrom);
  if (containerIndex < 0) return false;
  const container = requiredAt(tokens, containerIndex);
  if (container.type === 'tr_open') {
    const closeIndex = closeByOpen.get(containerIndex);
    if (closeIndex === undefined) return false;
    const cellIndex = markdownTableCellIndex(source, edit.previewFrom);
    const cellOpens = tokens
      .slice(containerIndex + 1, closeIndex)
      .map((token, index) => ({ token, index: containerIndex + 1 + index }))
      .filter(
        ({ token }) =>
          (token.type === 'th_open' || token.type === 'td_open') &&
          token.level === container.level + 1,
      );
    const cell = cellOpens[cellIndex];
    return cell
      ? attachDeletionInContainer(tokens, source, cell.index, closeByOpen, edit, markup)
      : false;
  }
  return attachDeletionInContainer(tokens, source, containerIndex, closeByOpen, edit, markup);
}

function attachUnrenderedDeletions(
  tokens: Token[],
  sourceTokens: Token[],
  projectionSource: string,
  source: string,
  edits: ProjectionEdit[],
  blockDeletions: Set<string>,
  env: MarkdownRenderEnv,
): void {
  for (const edit of edits) {
    if (!edit.expected || edit.replacement) continue;
    const markup = projectedDeletion(edit, 'markdown', env);
    if (
      !blockDeletions.has(edit.id) &&
      attachDeletionAtPoint(tokens, projectionSource, edit, markup)
    ) {
      continue;
    }
    if (
      blockDeletions.has(edit.id) &&
      attachNestedBlockDeletion(tokens, sourceTokens, source, edit, env)
    ) {
      continue;
    }
    const nextBlock = tokens.findIndex(
      (token) =>
        token.level === 0 &&
        token.nesting >= 0 &&
        Number.isInteger(spaceMeta(token).spaceBlockRange?.from) &&
        (spaceMeta(token).spaceBlockRange?.from ?? -1) >= edit.previewFrom,
    );
    const insertionIndex = nextBlock >= 0 ? nextBlock : tokens.length;
    tokens.splice(insertionIndex, 0, {
      type: 'html_block',
      tag: '',
      attrs: null,
      map: null,
      nesting: 0,
      level: 0,
      children: null,
      content: `${renderDeletedMarkdownBlock(edit, env)}\n`,
      markup: '',
      info: '',
      meta: null,
      block: true,
      hidden: false,
    } as Token);
  }
}

/** Render one parsed text run against the post-acceptance preview source. */
function renderProjectedSourceSegments(
  text: string,
  from: number,
  env: ProjectionRenderEnv,
  mode: 'code' | 'markdown' = 'code',
  sourceEnd = from + text.length,
): string {
  const projection = env.projection;
  const sourceAt = (offset: number) =>
    from + Math.round((offset / (text.length || 1)) * (sourceEnd - from));
  const textAt = (offset: number) =>
    Math.round(((offset - from) / (sourceEnd - from || 1)) * text.length);
  const relevant = projection.edits.filter((edit) => {
    if (edit.previewFrom === edit.previewTo) {
      if (edit.previewFrom < from || edit.previewFrom > sourceEnd) return false;
      return (
        !env.blockDeletions.has(edit.id) ||
        (edit.previewFrom > from && edit.previewFrom < sourceEnd)
      );
    }
    return edit.previewFrom < sourceEnd && edit.previewTo > from;
  });
  const points = new Set([0, text.length]);
  for (const edit of relevant) {
    points.add(
      clamp(textAt(Math.max(from, Math.min(sourceEnd, edit.previewFrom))), 0, text.length),
    );
    points.add(clamp(textAt(Math.max(from, Math.min(sourceEnd, edit.previewTo))), 0, text.length));
  }
  const cuts = [...points].sort((left, right) => left - right);
  let html = '';
  for (let index = 0; index < cuts.length - 1; index += 1) {
    const start = requiredAt(cuts, index),
      end = requiredAt(cuts, index + 1);
    const previewFrom = sourceAt(start),
      previewTo = sourceAt(end);
    for (const edit of relevant) {
      if (
        !env.deletedEdits.has(edit.id) &&
        edit.expected &&
        edit.previewFrom < previewTo &&
        edit.previewTo > previewFrom
      ) {
        html += projectedDeletion(edit, mode, env);
        env.deletedEdits.add(edit.id);
      }
      if (
        edit.previewFrom === edit.previewTo &&
        edit.expected &&
        edit.previewFrom === previewFrom &&
        !env.deletedEdits.has(edit.id)
      ) {
        html += projectedDeletion(edit, mode, env);
        env.deletedEdits.add(edit.id);
      }
    }
    const raw = text.slice(start, end);
    const edit = relevant.find(
      (item) =>
        item.previewFrom < item.previewTo &&
        item.previewFrom < previewTo &&
        item.previewTo > previewFrom,
    );
    if (edit) {
      html += `<ins class="space-suggestion-insert" data-suggestion-id="${suggestionId(edit)}">${escapeHtml(raw)}</ins>`;
      env.insertedEdits.add(edit.id);
    } else {
      const mapped = projection.sourceRange(previewFrom, previewTo);
      html += mapped
        ? `<span class="space-src" data-src-from="${mapped.from}" data-src-to="${mapped.to}">${escapeHtml(raw)}</span>`
        : escapeHtml(raw);
    }
  }
  for (const edit of relevant) {
    if (
      edit.previewFrom === edit.previewTo &&
      edit.expected &&
      edit.previewFrom === sourceEnd &&
      !env.deletedEdits.has(edit.id)
    ) {
      html += projectedDeletion(edit, mode, env);
      env.deletedEdits.add(edit.id);
    }
  }
  return html;
}

/** Render source-backed text with the same interval logic in prose and code. */
function renderSourceSegments(
  text: string,
  from: number,
  suggestions: MarkdownSuggestion[],
  {
    sourceEnd = from + text.length,
    mode = 'code',
    showDeletedWhitespace = false,
    sourceOffset = 0,
  }: {
    sourceEnd?: number;
    mode?: 'code' | 'markdown';
    showDeletedWhitespace?: boolean;
    sourceOffset?: number;
  } = {},
): string {
  const sourceLength = sourceEnd - from;
  const sourceAt = (offset: number) =>
    from + Math.round((offset / (text.length || 1)) * sourceLength);
  const textAt = (offset: number) =>
    sourceLength === text.length
      ? offset - from
      : Math.round(((offset - from) / (sourceLength || 1)) * text.length);
  const relevant = suggestions.filter((item) =>
    item.from === item.to
      ? item.from >= from && item.from <= sourceEnd
      : item.from < sourceEnd && item.to > from,
  );
  const points = new Set([0, text.length]);
  for (const item of relevant) {
    points.add(clamp(textAt(Math.max(from, Math.min(sourceEnd, item.from))), 0, text.length));
    points.add(clamp(textAt(Math.max(from, Math.min(sourceEnd, item.to))), 0, text.length));
  }
  const cuts = [...points].sort((left, right) => left - right);
  let html = '';
  for (let index = 0; index < cuts.length - 1; index += 1) {
    const start = requiredAt(cuts, index),
      end = requiredAt(cuts, index + 1);
    const sourceFrom = sourceAt(start),
      sourceTo = sourceAt(end);
    for (const item of relevant.filter(
      (entry) => entry.from === entry.to && textAt(entry.from) === start,
    ))
      html += insertedText(item, mode);
    const suggestion = relevant.find(
      (item) => item.from < item.to && item.from < sourceTo && item.to > sourceFrom,
    );
    const raw = text.slice(start, end);
    const content =
      suggestion && showDeletedWhitespace && !raw.trim()
        ? sourceTextForDisplay(raw)
        : escapeHtml(raw);
    html += suggestion
      ? `<del class="space-src space-suggestion-delete" data-src-from="${sourceOffset + sourceFrom}" data-src-to="${sourceOffset + sourceTo}" data-suggestion-id="${suggestionId(suggestion)}">${content}</del>`
      : `<span class="space-src" data-src-from="${sourceOffset + sourceFrom}" data-src-to="${sourceOffset + sourceTo}">${content}</span>`;
    for (const item of relevant.filter(
      (entry) =>
        entry.from < entry.to && entry.replacement && entry.to > sourceFrom && entry.to <= sourceTo,
    ))
      html += insertedText(item, mode);
  }
  for (const item of relevant.filter(
    (entry) => entry.from === entry.to && textAt(entry.from) === text.length,
  ))
    html += insertedText(item, mode);
  return html;
}

markdown.renderer.rules.code_inline = (
  tokens: Token[],
  index: number,
  _options: Required<MarkdownItOptions>,
  rawEnv?: Env,
) => {
  const token = requiredAt(tokens, index) as SpaceToken;
  const env = rawEnv as MarkdownRenderEnv;
  const suggestions = env.suggestions ?? [];
  const range = token.meta?.spaceSrc;
  if (env.projection && range)
    return `<code class="space-inline-code">${renderProjectedSourceSegments(token.content, range.from, env as ProjectionRenderEnv, 'code', range.to)}</code>`;
  if (!range || !hasSuggestionInRange(range.from, range.to, suggestions)) {
    const data = range ? ` data-src-from="${range.from}" data-src-to="${range.to}"` : '';
    return `<code class="space-src space-inline-code"${data}>${escapeHtml(token.content)}</code>`;
  }
  return `<code class="space-inline-code">${renderSourceText(token.content, range.from, suggestions, 'code', env.sourceOffset || 0)}</code>`;
};

markdown.renderer.rules.fence = (
  tokens: Token[],
  index: number,
  _options: Required<MarkdownItOptions>,
  rawEnv?: Env,
) => {
  const token = requiredAt(tokens, index) as SpaceToken;
  const env = rawEnv as MarkdownRenderEnv;
  const suggestions = env.suggestions ?? [];
  const info = token.info ? markdown.utils.unescapeAll(token.info).trim() : '';
  const language = info.split(/\s+/g)[0];
  const range = token.meta?.spaceSrc;
  const languageClass = language
    ? ` class="language-${escapeHtml(language)} space-src"`
    : ' class="space-src"';
  if (env.projection && range) {
    return `<pre class="space-code-block"><code${languageClass}>${renderProjectedSourceSegments(token.content, range.from, env as ProjectionRenderEnv, 'code', range.to)}</code></pre>\n`;
  }
  if (env.projection && range) {
    return `<pre class="space-code-block"><code${languageClass}>${renderProjectedSourceSegments(token.content, range.from, env as ProjectionRenderEnv, 'code')}</code></pre>\n`;
  }
  if (!range || !hasSuggestionInRange(range.from, range.to, suggestions)) {
    const data = range ? ` data-src-from="${range.from}" data-src-to="${range.to}"` : '';
    return `<pre class="space-code-block"><code${languageClass}${data}>${escapeHtml(token.content)}${token.meta?.spaceAfterCodeHtml || ''}</code></pre>\n`;
  }
  return `<pre class="space-code-block"><code${languageClass}>${renderSourceText(token.content, range.from, suggestions, 'code', env.sourceOffset || 0)}${token.meta?.spaceAfterCodeHtml || ''}</code></pre>\n`;
};

markdown.renderer.rules.code_block = (
  tokens: Token[],
  index: number,
  _options: Required<MarkdownItOptions>,
  rawEnv?: Env,
) => {
  const token = requiredAt(tokens, index) as SpaceToken;
  const env = rawEnv as MarkdownRenderEnv;
  const suggestions = env.suggestions ?? [];
  const lines = token.meta?.spaceLines;
  if (env.projection && lines?.length) {
    const body = lines
      .map((line) =>
        renderProjectedSourceSegments(
          line.text,
          line.from,
          env as ProjectionRenderEnv,
          'code',
          line.to,
        ),
      )
      .join('');
    return `<pre class="space-code-block"><code class="space-src">${body}</code></pre>\n`;
  }
  if (lines?.length) {
    if (!lines.some((line) => hasSuggestionInRange(line.from, line.to, suggestions))) {
      const body = lines
        .map(
          (line) =>
            `<span class="space-src" data-src-from="${line.from}" data-src-to="${line.to}">${escapeHtml(line.text)}</span>`,
        )
        .join('');
      return `<pre class="space-code-block"><code class="space-src">${body}${token.meta?.spaceAfterCodeHtml || ''}</code></pre>\n`;
    }
    const body = lines
      .map((line) =>
        renderSourceText(line.text, line.from, suggestions, 'code', env.sourceOffset || 0),
      )
      .join('');
    return `<pre class="space-code-block"><code class="space-src">${body}${token.meta?.spaceAfterCodeHtml || ''}</code></pre>\n`;
  }
  return `<pre class="space-code-block"><code class="space-src">${escapeHtml(token.content)}${token.meta?.spaceAfterCodeHtml || ''}</code></pre>\n`;
};

function renderSourceText(
  text: string,
  from: number,
  suggestions: MarkdownSuggestion[],
  mode: 'code' | 'markdown' = 'code',
  sourceOffset = 0,
): string {
  return renderSourceSegments(text, from, suggestions, { mode, sourceOffset });
}

function hasSuggestionInRange(
  from: number,
  to: number,
  suggestions: MarkdownSuggestion[],
): boolean {
  return suggestions.some((item) =>
    item.from === item.to ? item.from >= from && item.from <= to : item.from < to && item.to > from,
  );
}

markdown.renderer.rules.table_open = (tokens, index) =>
  `<div class="milkdown-table-block space-table-wrap"><table>\n${requiredAt(tokens, index).meta?.spaceAfterHtml || ''}`;

markdown.renderer.rules.table_close = (tokens, index) =>
  (requiredAt(tokens, index).meta?.spaceAfterHtml || '') + '</table></div>\n';

/**
 * Render Markdown and annotate text/code nodes with their source ranges.
 * Raw HTML stays escaped; callers keep using a single sanitised HTML insertion.
 * @param {string} source - accepted Markdown source.
 * @returns {string} escaped HTML with `data-src-from` / `data-src-to` markers.
 */
export function renderMarkdown(
  source: string,
  suggestions: MarkdownSuggestion[] = [],
  parseDocumentLink?: MarkdownRenderEnv['parseDocumentLink'],
  assetUrls?: Readonly<Record<string, string>>,
): string {
  const active = suggestions.filter(
    (item) => item.status === 'pending' || item.status === 'conflicted',
  );
  if (active.some((item) => item.status === 'conflicted')) {
    const tokens = markdown.parse(source, {});
    joinEmptyOrderedListWithFollowingBlock(tokens);
    annotateTokens(tokens, source, markdown.utils.unescapeAll);
    placeUnmappedSuggestions(tokens, source, active);
    return markdown.renderer.render(tokens, markdown.options, {
      suggestions: active,
      parseDocumentLink,
      assetUrls,
    });
  }
  const projection = createReviewProjection(source, active);
  if (projection.edits.length !== active.length) {
    const tokens = markdown.parse(source, {});
    joinEmptyOrderedListWithFollowingBlock(tokens);
    annotateTokens(tokens, source, markdown.utils.unescapeAll);
    placeUnmappedSuggestions(tokens, source, active);
    return markdown.renderer.render(tokens, markdown.options, {
      suggestions: active,
      parseDocumentLink,
      assetUrls,
    });
  }
  const tokens = markdown.parse(projection.source, {});
  joinEmptyOrderedListWithFollowingBlock(tokens);
  annotateTokens(tokens, projection.source, markdown.utils.unescapeAll);
  placeProjectionFallbacks(tokens, projection);
  const hasDeletions = projection.edits.some((item) => item.expected && !item.replacement);
  const sourceTokens = hasDeletions ? markdown.parse(source, {}) : [];
  if (hasDeletions) annotateTokens(sourceTokens, source, markdown.utils.unescapeAll);
  const blockRanges = hasDeletions ? sourceBlockRanges(sourceTokens, source) : [];
  const blockDeletions = new Set(
    projection.edits
      .filter((item) => isWholeBlockDeletion(item, blockRanges))
      .map((item) => item.id),
  );
  const env: ProjectionRenderEnv = {
    parseDocumentLink,
    assetUrls,
    projection,
    deletedEdits: new Set<string>(),
    insertedEdits: new Set<string>(),
    blockDeletions,
  };
  const html = markdown.renderer.render(tokens, markdown.options, env);
  // Every pending deletion must remain visible. Normally it is marked against
  // its projected text run; when its entire anchor text is gone (or its block
  // was removed), render the deleted Markdown as its own block instead of
  // silently dropping the suggestion.
  const missingDeletions = projection.edits.filter(
    (item) => item.expected && !item.replacement && !env.deletedEdits.has(item.id),
  );
  if (!missingDeletions.length) return html;
  attachUnrenderedDeletions(
    tokens,
    sourceTokens,
    projection.source,
    source,
    missingDeletions,
    blockDeletions,
    env,
  );
  return markdown.renderer.render(tokens, markdown.options, {
    ...env,
    deletedEdits: new Set<string>(),
    insertedEdits: new Set<string>(),
  });
}

/**
 * Return the Markdown source that the review renderer actually uses for
 * pending suggestions. Pending image suggestions must be resolved through the
 * same asset contract as accepted-body images.
 */
export function previewMarkdownSource(
  source: string,
  suggestions: MarkdownSuggestion[] = [],
): string {
  const active = suggestions.filter(
    (item) => item.status === 'pending' || item.status === 'conflicted',
  );
  if (active.some((item) => item.status === 'conflicted')) return source;
  const projection = createReviewProjection(source, active);
  return projection.edits.length === active.length ? projection.source : source;
}

const suggestionId = (item: MarkdownSuggestion) => escapeHtml(item.id);

function renderListItems(
  items: ListItem[],
  suggestionId: string,
  point: string | null = null,
): string {
  let first = true;
  const render = (item: ListItem): string => {
    const anchor = point && first ? point : `data-suggestion-id="${suggestionId}"`;
    first = false;
    const firstChild = item.children[0];
    const nested = firstChild
      ? `<${firstChild.ordered ? 'ol' : 'ul'}>${item.children.map(render).join('')}</${firstChild.ordered ? 'ol' : 'ul'}>`
      : '';
    return `<li class="space-suggestion-insert-block"><ins class="space-suggestion-insert" ${anchor}>${inlineMarkdown(item.text)}</ins>${nested}</li>`;
  };
  return items.map(render).join('');
}

function sourceTextForDisplay(text: string): string {
  if (!text) return '';
  const whitespaceOnly = !text.trim();
  return escapeHtml(text)
    .replace(/\t/g, whitespaceOnly ? '⇥' : '\t')
    .replace(/ /g, whitespaceOnly ? '·' : ' ')
    .replace(/\r?\n/g, '↵<br>');
}

function tokenSourceRanges(tokens: Token[]): SourceRange[] {
  return tokens.flatMap((token) => {
    if (token.type === 'inline')
      return ((token.children || []) as SpaceToken[]).flatMap((child) => [
        ...(spaceMeta(child).spaceRuns || []),
        ...(spaceMeta(child).spaceSrc ? [spaceMeta(child).spaceSrc!] : []),
      ]);
    if (spaceMeta(token).spaceSrc) return [spaceMeta(token).spaceSrc!];
    return spaceMeta(token).spaceLines || [];
  });
}

function suggestionIsRendered(item: MarkdownSuggestion, ranges: SourceRange[]): boolean {
  return item.from === item.to
    ? ranges.some((range) => item.from >= range.from && item.from <= range.to)
    : ranges.some((range) => item.from < range.to && item.to <= range.to && item.to > range.from);
}

function pairTokenBlocks(tokens: Token[]): Map<number, number> {
  const stack: number[] = [];
  const closeByOpen = new Map<number, number>();
  for (let index = 0; index < tokens.length; index += 1) {
    if (requiredAt(tokens, index).nesting === 1) stack.push(index);
    if (requiredAt(tokens, index).nesting === -1) {
      const open = stack.pop();
      if (open !== undefined) closeByOpen.set(open, index);
    }
  }
  return closeByOpen;
}

function tokenContains(token: Token, item: Pick<MarkdownSuggestion, 'from' | 'to'>): boolean {
  const range = spaceMeta(token).spaceBlockRange;
  if (!range) return false;
  return item.from === item.to
    ? item.from >= range.from && item.from <= range.to
    : item.from < range.to && item.to > range.from;
}

function tableInsertionMarkup(rows: string[][], item: MarkdownSuggestion): string {
  const id = suggestionId(item);
  const point = `data-src-from="${item.from}" data-src-to="${item.to}" data-suggestion-id="${id}"`;
  return rows
    .map(
      (cells, rowIndex) =>
        `<tr class="space-suggestion-insert-row">${cells
          .map((cell, cellIndex) => {
            const anchor = rowIndex === 0 && cellIndex === 0 ? point : `data-suggestion-id="${id}"`;
            return `<td><ins class="space-suggestion-insert" ${anchor}>${inlineMarkdown(cell)}</ins></td>`;
          })
          .join('')}</tr>`,
    )
    .join('');
}

function fallbackMarkup(
  item: MarkdownSuggestion,
  source: string,
  hasVisibleDeletion: boolean,
): string {
  const id = suggestionId(item);
  const structure = replacementStructure(item.replacement || '');
  if (structure?.kind === 'list') {
    const point =
      item.from === item.to
        ? `data-src-from="${item.from}" data-src-to="${item.to}" data-suggestion-id="${id}"`
        : null;
    return renderListItems(structure.items, id, point);
  }
  if (structure?.kind === 'table') return tableInsertionMarkup(structure.rows, item);
  if (item.from === item.to) {
    const point = `data-src-from="${item.from}" data-src-to="${item.to}" data-suggestion-id="${id}"`;
    return `<ins class="space-suggestion-insert" ${point}>${inlineMarkdown(item.replacement)}</ins>`;
  }
  const inserted = `<ins class="space-suggestion-insert" data-suggestion-id="${id}">${inlineMarkdown(item.replacement)}</ins>`;
  if (hasVisibleDeletion) return inserted;
  return `<span class="space-suggestion-source-diff" data-suggestion-id="${id}"><del class="space-src space-suggestion-delete" data-src-from="${item.from}" data-src-to="${item.to}" data-suggestion-id="${id}">${sourceTextForDisplay(source.slice(item.from, item.to))}</del>${inserted}</span>`;
}

/** Attach suggestions with no visible source anchor to their Markdown token. */
function placeUnmappedSuggestions(
  tokens: Token[],
  source: string,
  suggestions: MarkdownSuggestion[],
): void {
  const ranges = tokenSourceRanges(tokens);
  const closeByOpen = pairTokenBlocks(tokens);
  for (const item of suggestions) {
    const structure = replacementStructure(item.replacement || '');
    const trailingEmptyOrderedMarker = !item.expected?.trim()
      ? source.slice(0, item.from).match(/(?:^|\n)[ \t]*(\d+[.)])[ \t]*(?:\r?\n[ \t]*)*$/)
      : null;
    if (trailingEmptyOrderedMarker && structure?.kind !== 'table' && structure?.kind !== 'list') {
      const markup = fallbackMarkup(item, source, false);
      for (let index = 0; index < tokens.length; index += 1) {
        if (requiredAt(tokens, index).type !== 'ordered_list_open') continue;
        const closeIndex = closeByOpen.get(index);
        if (closeIndex === undefined) continue;
        const markerLineStart =
          (trailingEmptyOrderedMarker.index ?? 0) +
          (trailingEmptyOrderedMarker[0].startsWith('\n') ? 1 : 0);
        const markerLine = source.slice(0, markerLineStart).split(/\r?\n/).length - 1;
        const itemOpen = tokens.findLastIndex(
          (token, position) =>
            position < closeIndex &&
            token.type === 'list_item_open' &&
            token.map?.[0] === markerLine,
        );
        if (itemOpen < index) continue;
        requiredAt(tokens, itemOpen).meta = {
          ...(requiredAt(tokens, itemOpen).meta || {}),
          spaceAfterHtml: markup,
        };
        break;
      }
      if (tokens.some((token) => token.type === 'inline' && token.meta?.spaceReviewInserted))
        continue;
    }
    if (
      item.from === item.to &&
      structure?.kind === 'table' &&
      attachInsertedTableRows(tokens, source, item, structure.rows, closeByOpen)
    )
      continue;
    if (suggestionIsRendered(item, ranges)) continue;
    const blockType =
      structure?.kind === 'table'
        ? 'tr_open'
        : structure?.kind === 'list'
          ? 'list_item_open'
          : null;
    const blockOpen = blockType
      ? tokens.findIndex((token) => token.type === blockType && tokenContains(token, item))
      : -1;
    const blockClose = blockOpen >= 0 ? closeByOpen.get(blockOpen) : undefined;
    const inlineIndex = tokens.findIndex(
      (token) => token.type === 'inline' && tokenContains(token, item),
    );
    const nearestInline =
      inlineIndex >= 0 ? inlineIndex : tokens.findIndex((token) => token.type === 'inline');
    const codeIndex = tokens.findIndex(
      (token) => ['fence', 'code_block'].includes(token.type) && tokenContains(token, item),
    );
    const hasVisibleDeletion =
      item.from < item.to && ranges.some((range) => item.from < range.to && item.to > range.from);
    const markup = fallbackMarkup(item, source, hasVisibleDeletion);
    let targetIndex = blockClose ?? (codeIndex >= 0 ? codeIndex : nearestInline);
    if (targetIndex < 0) continue;
    let target = requiredAt(tokens, targetIndex);
    if (target.type === 'inline') {
      const children = (target.children || []) as SpaceToken[];
      const mappedChildren = children.flatMap((child, index) => {
        const childRanges =
          spaceMeta(child).spaceRuns ||
          (spaceMeta(child).spaceSrc ? [spaceMeta(child).spaceSrc!] : []);
        return child.type === 'text' && childRanges.length
          ? [{ child, index, ranges: childRanges }]
          : [];
      });
      let anchor;
      let edge;
      if (hasVisibleDeletion) {
        const overlap = mappedChildren
          .filter((entry) =>
            entry.ranges.some((range) => item.from < range.to && item.to > range.from),
          )
          .at(-1);
        if (overlap) {
          anchor = overlap.child;
          edge = 'spaceAfterHtml';
        }
      } else if (mappedChildren.length) {
        const previous = mappedChildren
          .filter((entry) => entry.ranges.some((range) => range.to <= item.from))
          .at(-1);
        if (previous) {
          anchor = previous.child;
          edge = 'spaceAfterHtml';
        } else {
          anchor = requiredAt(mappedChildren, 0).child;
          edge = 'spaceBeforeHtml';
        }
      }
      if (anchor) {
        const meta = spaceMeta(anchor);
        anchor.meta = {
          ...(anchor.meta || {}),
          [edge!]: `${meta[edge as keyof SpaceMeta] || ''}${markup}`,
        };
        continue;
      }
      const blockIndex = hasVisibleDeletion ? targetIndex + 1 : targetIndex - 1;
      const block = requiredAt(tokens, blockIndex);
      if (block && block.type.endsWith(hasVisibleDeletion ? '_close' : '_open')) {
        targetIndex = blockIndex;
        target = block;
      }
    }
    const code = ['fence', 'code_block'].includes(target.type);
    const codeMarkup = code
      ? `<span class="space-suggestion-insert" data-suggestion-id="${suggestionId(item)}">${sourceTextForDisplay(item.replacement)}</span>`
      : markup;
    const property = code ? 'spaceAfterCodeHtml' : 'spaceAfterHtml';
    target.meta = {
      ...(target.meta || {}),
      [property]: `${target.meta?.[property] || ''}${codeMarkup}`,
    };
  }
}
