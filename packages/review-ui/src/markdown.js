import MarkdownIt from 'markdown-it';
export { capturePreviewSelection, rangeRects, readSourceSpans, scrollSourceRange, sourceRangeToDom } from './markdown-dom.js';

const markdown = new MarkdownIt({ html: false, linkify: false, breaks: false });
const deletedMarkdown = new MarkdownIt({ html: false, linkify: false, breaks: false });
deletedMarkdown.renderer.rules.link_open = () => '';
deletedMarkdown.renderer.rules.link_close = () => '';
deletedMarkdown.renderer.rules.image = (tokens, index) => escapeHtml(tokens[index].content);

const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
const escapeHtml = value => String(value).replace(/[&<>"]/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[character]);
const inlineMarkdown = value => markdown.renderInline(String(value)).replace(/\n/g, '<br>');
const insertedText = (item, mode = 'markdown') => `<ins class="space-suggestion-insert" data-suggestion-id="${escapeHtml(item.id)}">${mode === 'code' ? escapeHtml(item.replacement) : inlineMarkdown(item.replacement)}</ins>`;

/**
 * Match one rendered text token back onto the Markdown source.
 *
 * Markdown-it normalises entities and backslash escapes in text tokens, so the
 * rendered string is not always byte-identical to the source. Walk both strings
 * and return runs whose rendered text maps to an exact source range. Plain runs
 * stay merged so a DOM text offset inside a run maps 1:1 to a source offset;
 * entity/escape runs carry their whole source construct.
 * @param {string} source - complete Markdown source.
 * @param {number} start - source offset to begin searching from.
 * @param {string} rendered - decoded text emitted by markdown-it.
 * @returns {{runs: Array<{text: string, from: number, to: number}>, end: number}|null}
 */
function matchText(source, start, rendered) {
  if (!rendered) return { runs: [], end: start };
  let cursor = start;
  let index = 0;
  let plain = null;
  const runs = [];
  const pushPlain = (character, from, to) => {
    if (plain && plain.to === from) {
      plain.text += character;
      plain.to = to;
    } else {
      plain = { text: character, from, to };
      runs.push(plain);
    }
  };
  while (index < rendered.length) {
    const character = rendered[index];
    if (source[cursor] === '&') {
      const semi = source.indexOf(';', cursor + 1);
      if (semi > cursor && semi - cursor <= 32) {
        const decoded = markdown.utils.unescapeAll(source.slice(cursor, semi + 1));
        if (decoded && decoded !== source.slice(cursor, semi + 1) && rendered.startsWith(decoded, index)) {
          runs.push({ text: decoded, from: cursor, to: semi + 1 });
          plain = null;
          cursor = semi + 1;
          index += decoded.length;
          continue;
        }
      }
    }
    if (source[cursor] === '\\' && cursor + 1 < source.length && source[cursor + 1] === character) {
      runs.push({ text: character, from: cursor, to: cursor + 2 });
      plain = null;
      cursor += 2;
      index += 1;
      continue;
    }
    if (source[cursor] === character) {
      pushPlain(character, cursor, cursor + 1);
      cursor += 1;
      index += 1;
      continue;
    }
    return null;
  }
  return { runs, end: cursor };
}

/** Skip inline syntax only when the rendered text maps exactly to source. */
function findTextMatch(source, start, rendered) {
  const direct = matchText(source, start, rendered);
  if (direct) return direct;
  for (let position = start + 1; position < source.length; position += 1) {
    if (source[position] !== rendered[0] && source[position] !== '&' && source[position] !== '\\') continue;
    const matched = matchText(source, position, rendered);
    if (matched) return matched;
  }
  return null;
}

function findMatchingMarkdownBracket(source, openIndex) {
  let depth = 0;
  let codeTicks = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === '\\') { index += 1; continue; }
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
    if (source[index] === '[') depth += 1;
    if (source[index] === ']' && --depth === 0) return index;
  }
  return -1;
}

function findMatchingMarkdownParen(source, openIndex) {
  let depth = 0;
  let codeTicks = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === '\\') { index += 1; continue; }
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
    if (source[index] === '(') depth += 1;
    if (source[index] === ')' && --depth === 0) return index;
  }
  return -1;
}

function lineStartOffsets(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) if (source[index] === '\n') starts.push(index + 1);
  return starts;
}

function fenceSource(token, source, starts) {
  if (!token.map) return null;
  const lineStart = starts[token.map[0]];
  if (!Number.isInteger(lineStart)) return null;
  const firstBreak = source.indexOf('\n', lineStart);
  if (firstBreak < 0) return null;
  const codeStart = firstBreak + 1;
  if (source.slice(codeStart, codeStart + token.content.length) === token.content) return { from: codeStart, to: codeStart + token.content.length };
  const at = source.indexOf(token.content, lineStart);
  return at < 0 ? null : { from: at, to: at + token.content.length };
}

function codeBlockLines(token, source, starts) {
  if (!token.map) return null;
  const parts = token.content.match(/[^\n]*\n|[^\n]+$/g);
  if (!parts) return null;
  const lines = [];
  for (let index = 0; index < parts.length; index += 1) {
    const lineStart = starts[token.map[0] + index];
    if (!Number.isInteger(lineStart)) return null;
    const lineEnd = source.indexOf('\n', lineStart);
    const sourceLine = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd);
    const part = parts[index];
    const body = part.endsWith('\n') ? part.slice(0, -1) : part;
    if (!body) {
      if (lineEnd < 0) return null;
      lines.push({ from: lineStart, to: lineStart + 1, text: '\n' });
      continue;
    }
    const at = sourceLine.indexOf(body);
    if (at < 0) return null;
    const from = lineStart + at;
    const to = from + part.length;
    if (source.slice(from, to) !== part) return null;
    lines.push({ from, to, text: part });
  }
  return lines;
}

function annotateInline(token, source, cursor) {
  let position = cursor;
  const children = token.children || [];
  const links = [];
  for (const child of children) {
    switch (child.type) {
      case 'text': {
        const matched = findTextMatch(source, position, child.content);
        if (matched) {
          if (matched.runs.length) child.meta = { ...(child.meta || {}), spaceRuns: matched.runs };
          position = matched.end;
        }
        break;
      }
      case 'code_inline': {
        const marker = child.markup || '`';
        const open = source.indexOf(marker, position);
        if (open < 0) break;
        const from = open + marker.length;
        const to = from + child.content.length;
        if (source.slice(from, to) === child.content) {
          child.meta = { ...(child.meta || {}), spaceSrc: { from, to } };
          position = to;
          if (source.slice(position, position + marker.length) === marker) position += marker.length;
        } else {
          const at = source.indexOf(child.content, open + marker.length);
          if (at >= 0) {
            child.meta = { ...(child.meta || {}), spaceSrc: { from: at, to: at + child.content.length } };
            position = at + child.content.length;
          }
        }
        break;
      }
      case 'image': {
        const open = source.indexOf('![', position);
        if (open < 0) break;
        const labelClose = findMatchingMarkdownBracket(source, open + 1);
        const destinationOpen = labelClose >= 0 && source[labelClose + 1] === '(' ? labelClose + 1 : -1;
        const referenceOpen = labelClose >= 0 && source[labelClose + 1] === '[' ? labelClose + 1 : -1;
        const referenceClose = referenceOpen >= 0 ? findMatchingMarkdownBracket(source, referenceOpen) : -1;
        const close = destinationOpen >= 0 ? findMatchingMarkdownParen(source, destinationOpen)
          : referenceClose >= 0 ? referenceClose : labelClose;
        if (close >= 0) position = close + 1;
        break;
      }
      case 'link_open': {
        const autolink = child.markup === 'autolink';
        const open = source.indexOf(autolink ? '<' : '[', position);
        child.meta = { ...(child.meta || {}), spaceAutolink: autolink, spaceLinkOpen: open };
        links.push(child);
        break;
      }
      case 'link_close': {
        const opening = links.pop();
        const autolink = opening?.meta?.spaceAutolink;
        if (autolink) {
          if (source[position] === '>') position += 1;
          break;
        }
        const open = opening?.meta?.spaceLinkOpen ?? -1;
        const close = open >= 0 ? findMatchingMarkdownBracket(source, open) : -1;
        if (close < 0) break;
        if (source[close + 1] === '(') {
          const end = findMatchingMarkdownParen(source, close + 1);
          position = end >= 0 ? end + 1 : close + 1;
        } else if (source[close + 1] === '[') {
          const end = findMatchingMarkdownBracket(source, close + 1);
          position = end >= 0 ? end + 1 : close + 1;
        } else {
          position = close + 1;
        }
        break;
      }
      case 'softbreak':
      case 'hardbreak': {
        const end = source.indexOf('\n', position);
        if (end >= 0) position = end + 1;
        break;
      }
      case 'html_inline':
        position += child.content.length;
        break;
      default:
        break;
    }
  }
  return position;
}

function annotateTokens(tokens, source) {
  const starts = lineStartOffsets(source);
  let cursor = 0;
  for (const token of tokens) {
    if (token.map) {
      token.meta = { ...(token.meta || {}), spaceBlockRange: {
        from: starts[token.map[0]],
        to: starts[token.map[1]] ?? source.length,
      } };
    }
    if (token.type === 'inline') {
      if (token.map && Number.isInteger(starts[token.map[0]])) cursor = Math.max(cursor, starts[token.map[0]]);
      cursor = annotateInline(token, source, cursor);
    } else if (token.type === 'fence') {
      const range = fenceSource(token, source, starts);
      if (range) {
        token.meta = { ...(token.meta || {}), spaceSrc: range };
        cursor = Math.max(cursor, range.to);
        const closing = source.indexOf('\n', range.to);
        if (closing >= 0) cursor = Math.max(cursor, closing + 1);
      }
    } else if (token.type === 'code_block') {
      const lines = codeBlockLines(token, source, starts);
      if (lines?.length) {
        token.meta = { ...(token.meta || {}), spaceLines: lines };
        cursor = Math.max(cursor, lines[lines.length - 1].to);
      }
    }
  }
}

markdown.renderer.rules.text = (tokens, index, options, env) => {
  const token = tokens[index];
  if (env.projection) {
    return (token.meta?.spaceBeforeHtml || '')
      + renderProjectedTextRun(token.meta?.spaceRuns || [], token.content, env)
      + (token.meta?.spaceAfterHtml || '');
  }
  const runs = token.meta?.spaceRuns;
  const before = token.meta?.spaceBeforeHtml || '';
  const rendered = runs?.length ? runs.map(run => renderTextRun(run, env.suggestions, env.sourceOffset || 0)).join('') : escapeHtml(token.content);
  return before + rendered + (token.meta?.spaceAfterHtml || '');
};

const blockOpenTypes = ['blockquote_open', 'bullet_list_open', 'ordered_list_open', 'list_item_open', 'heading_open', 'paragraph_open', 'table_open', 'thead_open', 'tbody_open', 'tr_open', 'th_open', 'td_open'];
const blockCloseTypes = ['blockquote_close', 'bullet_list_close', 'ordered_list_close', 'list_item_close', 'heading_close', 'paragraph_close', 'table_close', 'thead_close', 'tbody_close', 'tr_close', 'th_close', 'td_close'];

for (const type of blockOpenTypes) {
  markdown.renderer.rules[type] = (tokens, index, options) =>
    (tokens[index].meta?.spaceBeforeHtml || '')
      + markdown.renderer.renderToken(tokens, index, options)
      + (tokens[index].meta?.spaceAfterHtml || '');
}

for (const type of blockCloseTypes) {
  markdown.renderer.rules[type] = (tokens, index, options) =>
    (tokens[index].meta?.spaceAfterHtml || '') + markdown.renderer.renderToken(tokens, index, options);
}

function renderTextRun(run, suggestions, sourceOffset = 0) {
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
function joinEmptyOrderedListWithFollowingBlock(tokens) {
  let index = 0;
  while (index < tokens.length) {
    if (tokens[index].type !== 'ordered_list_open') { index += 1; continue; }
    const closeIndex = pairTokenBlocks(tokens).get(index);
    if (closeIndex === undefined || tokens[closeIndex - 1]?.type !== 'list_item_close') { index += 1; continue; }
    const emptyItemClose = closeIndex - 1;
    const emptyItemOpen = tokens.findLastIndex((token, position) => position < emptyItemClose && token.type === 'list_item_open');
    if (emptyItemOpen < index) { index = closeIndex + 1; continue; }
    // markdown-it represents an empty list item with an empty paragraph. Only
    // join it when that is the item's entire content; preserve any real blocks.
    const emptyItemContent = tokens.slice(emptyItemOpen + 1, emptyItemClose);
    const isEmptyItem = emptyItemContent.length === 0 || (emptyItemContent.length === 3
      && emptyItemContent[0].type === 'paragraph_open'
      && emptyItemContent[1].type === 'inline' && !emptyItemContent[1].content
      && emptyItemContent[2].type === 'paragraph_close');
    if (!isEmptyItem) { index = closeIndex + 1; continue; }
    const following = tokens[closeIndex + 1];
    const list = tokens[index];
    // Blank lines create a gap in source line maps without adding tokens, so
    // adjacent parsed blocks can still have non-equal map boundaries.
    if (!list.map || !following?.map || following.map[0] < list.map[1]) { index = closeIndex + 1; continue; }
    if (following.type === 'paragraph_open') {
      const paragraphClose = tokens.findIndex((token, position) => position > closeIndex + 1 && token.type === 'paragraph_close');
      const followingInline = tokens.slice(closeIndex + 1, paragraphClose).find(token => token.type === 'inline');
      if (paragraphClose < 0 || !followingInline) { index = closeIndex + 1; continue; }
      const paragraphOpen = { ...following, map: null, hidden: true };
      const paragraphCloseToken = { ...tokens[paragraphClose], map: null, hidden: true };
      tokens.splice(emptyItemClose, 0, paragraphOpen, followingInline, paragraphCloseToken);
      tokens.splice(closeIndex + 4, paragraphClose - closeIndex);
      index = emptyItemClose + 3;
    } else if (following.type === 'bullet_list_open' || following.type === 'ordered_list_open') {
      const followingCloseType = following.type === 'bullet_list_open' ? 'bullet_list_close' : 'ordered_list_close';
      const nextListClose = pairTokenBlocks(tokens).get(closeIndex + 1);
      if (nextListClose === undefined || tokens[nextListClose]?.type !== followingCloseType) { index = closeIndex + 1; continue; }
      const nextBlock = tokens.slice(closeIndex + 1, nextListClose + 1);
      const nextInline = nextBlock.find(token => token.type === 'inline');
      const paragraphOpen = nextBlock.find(token => token.type === 'paragraph_open');
      const paragraphCloseToken = nextBlock.find(token => token.type === 'paragraph_close');
      if (!nextInline || !paragraphOpen || !paragraphCloseToken) { index = closeIndex + 1; continue; }
      tokens.splice(emptyItemClose, 0,
        { ...paragraphOpen, map: null, hidden: true }, nextInline,
        { ...paragraphCloseToken, map: null, hidden: true });
      tokens.splice(closeIndex + 4, nextListClose - closeIndex);
      index = emptyItemClose + 3;
    } else index = closeIndex + 1;
  }
}

/** Apply pending replacements to a preview copy and retain a source map. */
function createReviewProjection(source, suggestions) {
  const edits = suggestions
    .filter(item => item.status === 'pending'
      && Number.isInteger(item.from) && Number.isInteger(item.to)
      && item.from >= 0 && item.from <= item.to && item.to <= source.length
      && source.slice(item.from, item.to) === item.expected)
    .toSorted((left, right) => left.from - right.from || left.to - right.to || (left.order || 0) - (right.order || 0));
  const chunks = [];
  const projectedEdits = [];
  let sourceCursor = 0;
  let projectedCursor = 0;
  let projectedSource = '';
  for (const item of edits) {
    if (item.from < sourceCursor) continue;
    if (item.from > sourceCursor) {
      const text = source.slice(sourceCursor, item.from);
      chunks.push({ kind: 'source', projectedFrom: projectedCursor, projectedTo: projectedCursor + text.length, sourceFrom: sourceCursor });
      projectedSource += text;
      projectedCursor += text.length;
    }
    const previewFrom = projectedCursor;
    const replacement = item.replacement || '';
    // If the source already ends with an empty ordered-list marker, the model
    // may include that marker again in its insertion. Keep the existing marker
    // as the list structure and project only the new item text; duplicating it
    // creates an empty numbered item followed by a second item on the next line.
    const emptyOrderedMarker = !item.expected?.trim()
      ? source.slice(0, item.from).match(/(?:^|\n)[ \t]*(\d+[.)])[ \t]*(?:\r?\n[ \t]*)*$/)
      : null;
    const repeatedOrderedMarker = emptyOrderedMarker
      ? replacement.match(/^(\d+[.)])[ \t]*\r?\n/)
      : null;
    const replacementAfterMarker = repeatedOrderedMarker && emptyOrderedMarker
      && repeatedOrderedMarker[1] === emptyOrderedMarker[1]
      ? replacement.slice(repeatedOrderedMarker[0].length)
      : replacement;
    const joinsEmptyOrderedMarker = Boolean(emptyOrderedMarker
      && (!repeatedOrderedMarker || repeatedOrderedMarker[1] === emptyOrderedMarker[1])
      && replacementStructure(replacementAfterMarker)?.kind !== 'list');
    // A model may format the proposed text as a new paragraph with leading
    // blank lines. Once attached to the existing empty list item, those line
    // breaks are separators rather than content and would otherwise leave an
    // empty `5.` line above the suggestion.
    const previewReplacement = joinsEmptyOrderedMarker
      ? replacementAfterMarker.replace(/^(?:[ \t]*\r?\n)+/, '')
      : replacementAfterMarker;
    const beginsWithOrderedMarker = item.expected === '' && /^(\d+[.)])[ \t]*\r?\n/.test(previewReplacement);
    const inlineOrderedReplacement = beginsWithOrderedMarker
      ? previewReplacement.replace(/^(\d+[.)])[ \t]*\r?\n/, '$1 ')
      : previewReplacement;
    if (emptyOrderedMarker && item.from === item.to) {
      // Keep the source's empty ordered-list item as the structural anchor.
      // Splicing suggested Markdown after `5.` makes markdown-it emit a second
      // list item (or a paragraph outside the list); render the proposal inside
      // the existing item after parsing instead.
      const displayText = replacementAfterMarker
        .replace(/^\s*(?:\d+[.)]|[-+*])(?:[ \t]+|\r?\n)/, '')
        .trim();
      projectedEdits.push({ ...item, previewFrom, previewTo: previewFrom, projectedKind: 'ordered-list-item', displayText });
      sourceCursor = item.to;
      continue;
    }
    if (joinsEmptyOrderedMarker) {
      // A bare `5.\n` is parsed as an empty list item followed by a paragraph.
      // Put the projected insertion after the marker on the same Markdown line
      // so ProseMirror renders it as the content of item 5.
      const projectedMarker = projectedSource.match(/([ \t]*)(\d+[.)])[ \t]*(?:\r?\n[ \t]*)*$/);
      if (projectedMarker) {
        projectedSource = projectedSource.slice(0, -projectedMarker[0].length)
          + `${projectedMarker[1]}${projectedMarker[2]} `;
        projectedCursor += `${projectedMarker[1]}${projectedMarker[2]} `.length - projectedMarker[0].length;
      }
    }
    const structure = replacementStructure(previewReplacement);
    if (item.from === item.to && structure?.kind === 'table') {
      // Keep the source projection valid Markdown. The row is added as a real
      // table row token after parsing, instead of splicing raw pipe syntax into
      // the neighboring paragraph or heading.
      projectedEdits.push({ ...item, previewFrom, previewTo: previewFrom, projectedKind: 'table-row', tableRows: structure.rows });
      sourceCursor = item.to;
      continue;
    }
    projectedSource += inlineOrderedReplacement;
    projectedCursor += inlineOrderedReplacement.length;
    const previewTo = projectedCursor;
    const joinsNextBlock = joinsEmptyOrderedMarker && item.to < source.length
      && !previewReplacement.endsWith('\n') && !source.slice(item.to).startsWith('\n');
    if (joinsNextBlock) {
      projectedSource += '\n';
      projectedCursor += 1;
    }
    projectedEdits.push({ ...item, previewFrom, previewTo, previewReplacement: inlineOrderedReplacement });
    sourceCursor = item.to;
  }
  if (sourceCursor < source.length) {
    const text = source.slice(sourceCursor);
    chunks.push({ kind: 'source', projectedFrom: projectedCursor, projectedTo: projectedCursor + text.length, sourceFrom: sourceCursor });
    projectedSource += text;
  }
  return {
    source: projectedSource,
    edits: projectedEdits,
    sourceRange(from, to) {
      const chunk = chunks.find(item => from >= item.projectedFrom && to <= item.projectedTo);
      return chunk ? { from: chunk.sourceFrom + from - chunk.projectedFrom, to: chunk.sourceFrom + to - chunk.projectedFrom } : null;
    },
  };
}

function projectedDeletion(edit, mode) {
  const content = mode === 'code' ? escapeHtml(edit.expected) : deletedMarkdown.renderInline(edit.expected);
  return `<del class="space-src space-suggestion-delete" data-src-from="${edit.from}" data-src-to="${edit.to}" data-suggestion-id="${suggestionId(edit)}">${content}</del>`;
}

function renderProjectedTextRun(runs, fallbackText, env) {
  if (!runs.length) return escapeHtml(fallbackText);
  return runs.map(run => renderProjectedSourceSegments(run.text, run.from, env, 'markdown', run.to)).join('');
}

function placeProjectionFallbacks(tokens, projection) {
  const ranges = tokenSourceRanges(tokens);
  const closeByOpen = pairTokenBlocks(tokens);
  for (const edit of projection.edits) {
    if (edit.projectedKind === 'table-row') {
      if (attachInsertedTableRows(tokens, projection.source, edit, edit.tableRows, closeByOpen)) continue;
    }
    if (edit.projectedKind === 'ordered-list-item') {
      if (attachOrderedListItemSuggestion(tokens, projection.source, edit)) continue;
    }
    if (!edit.replacement || ranges.some(range => edit.previewFrom < range.to && edit.previewTo > range.from)) continue;
    const deleted = edit.expected
      ? `<del class="space-src space-suggestion-delete" data-src-from="${edit.from}" data-src-to="${edit.to}" data-suggestion-id="${suggestionId(edit)}">${sourceTextForDisplay(edit.expected)}</del>`
      : '';
    const inserted = `<ins class="space-suggestion-insert space-suggestion-source-insert" data-suggestion-id="${suggestionId(edit)}">${sourceTextForDisplay(edit.replacement)}</ins>`;
    const markup = deleted + inserted;
    const inlineIndex = tokens.findIndex(token => token.type === 'inline' && tokenContains(token, { from: edit.previewFrom, to: edit.previewTo }));
    const targetIndex = inlineIndex >= 0 ? inlineIndex : tokens.findIndex(token => token.type === 'inline');
    if (targetIndex < 0) continue;
    const target = tokens[targetIndex];
    const mappedChildren = (target.children || []).flatMap((child, index) => {
      const childRanges = child.meta?.spaceRuns || (child.meta?.spaceSrc ? [child.meta.spaceSrc] : []);
      return child.type === 'text' && childRanges.length ? [{ child, index, ranges: childRanges }] : [];
    });
    const next = mappedChildren.find(entry => entry.ranges.some(range => range.from >= edit.previewFrom));
    const previous = mappedChildren.filter(entry => entry.ranges.some(range => range.to <= edit.previewFrom)).at(-1);
    const anchor = next?.child || previous?.child;
    if (anchor) {
      const edge = next ? 'spaceBeforeHtml' : 'spaceAfterHtml';
      anchor.meta = { ...(anchor.meta || {}), [edge]: `${anchor.meta?.[edge] || ''}${markup}` };
      continue;
    }
    const block = tokens[targetIndex + 1]?.type?.endsWith('_close') ? tokens[targetIndex + 1]
      : tokens[targetIndex - 1]?.type?.endsWith('_open') ? tokens[targetIndex - 1] : null;
    if (block) block.meta = { ...(block.meta || {}), spaceAfterHtml: `${block.meta?.spaceAfterHtml || ''}${markup}` };
  }
}

function attachOrderedListItemSuggestion(tokens, source, edit) {
  const marker = source.slice(0, edit.from).match(/(?:^|\n)[ \t]*(\d+[.)])[ \t]*(?:\r?\n[ \t]*)*$/);
  if (!marker) return false;
  const markerLineStart = marker.index + (marker[0].startsWith('\n') ? 1 : 0);
  const line = source.slice(0, markerLineStart).split(/\r?\n/).length - 1;
  const itemOpen = tokens.findIndex(token => token.type === 'list_item_open'
    && token.map?.[0] === line
    && tokens.slice(0, tokens.indexOf(token)).some(parent => parent.type === 'ordered_list_open'));
  if (itemOpen < 0) return false;
  const html = `<ins class="space-suggestion-insert" data-suggestion-id="${suggestionId(edit)}">${inlineMarkdown(edit.displayText || '')}</ins>`;
  tokens[itemOpen].meta = { ...(tokens[itemOpen].meta || {}), spaceAfterHtml: html };
  return true;
}

function attachInsertedTableRows(tokens, source, item, rows, closeByOpen = pairTokenBlocks(tokens)) {
  // Parsed table ranges are measured in the projected source when pending
  // replacements have already changed its length. Keep the original `from`
  // for DOM/source anchors, but match table blocks using the projection offset.
  const position = Number.isInteger(item.previewFrom) ? item.previewFrom : item.from;
  let tableOpenIndex = -1;
  let bestDistance = Infinity;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== 'table_open') continue;
    const range = token.meta?.spaceBlockRange;
    if (!range) continue;
    let distance;
    if (position >= range.from && position <= range.to) distance = 0;
    else if (position < range.from && !source.slice(position, range.from).trim()) distance = range.from - position;
    else if (position > range.to && !source.slice(range.to, position).trim()) distance = position - range.to;
    else continue;
    if (distance < bestDistance) { tableOpenIndex = index; bestDistance = distance; }
  }
  if (tableOpenIndex < 0) return false;
  const tableCloseIndex = closeByOpen.get(tableOpenIndex);
  if (tableCloseIndex === undefined) return false;
  const markup = tableInsertionMarkup(rows, item);
  const nextDataRow = tokens.findIndex((token, index) => index > tableOpenIndex && index < tableCloseIndex
    && token.type === 'tr_open' && token.meta?.spaceBlockRange?.from >= position);
  if (nextDataRow >= 0) {
    const token = tokens[nextDataRow];
    token.meta = { ...(token.meta || {}), spaceBeforeHtml: `${token.meta?.spaceBeforeHtml || ''}${markup}` };
  } else {
    const token = tokens[tableCloseIndex];
    token.meta = { ...(token.meta || {}), spaceAfterHtml: `${token.meta?.spaceAfterHtml || ''}${markup}` };
  }
  return true;
}

function renderDeletedMarkdownBlock(edit) {
  const tokens = markdown.parse(edit.expected, {});
  annotateTokens(tokens, edit.expected);
  const deletion = { ...edit, from: 0, to: edit.expected.length, replacement: '' };
  return markdown.renderer.render(tokens, markdown.options, {
    suggestions: [deletion],
    sourceOffset: edit.from,
  });
}

function isBlockMarkdown(source) {
  const tokens = markdown.parse(source, {});
  return tokens.some(token => token.level === 0 && token.nesting === 1
    && ['heading_open', 'blockquote_open', 'bullet_list_open', 'ordered_list_open', 'table_open'].includes(token.type))
    || tokens.some(token => token.level === 0 && ['fence', 'code_block', 'hr'].includes(token.type));
}

function attachDeletedBlocks(tokens, edits) {
  for (const edit of edits) {
    if (!edit.expected || edit.replacement || !isBlockMarkdown(edit.expected)) continue;
    const nextBlock = tokens.findIndex(token => token.level === 0 && token.nesting === 1
      && Number.isInteger(token.meta?.spaceBlockRange?.from)
      && token.meta.spaceBlockRange.from >= edit.previewFrom);
    const insertionIndex = nextBlock >= 0 ? nextBlock : tokens.length;
    tokens.splice(insertionIndex, 0, {
      type: 'html_block', tag: '', attrs: null, map: null, nesting: 0,
      level: 0, children: null, content: `${renderDeletedMarkdownBlock(edit)}\n`,
      markup: '', info: '', meta: null, block: true, hidden: false,
    });
  }
}

/** Render one parsed text run against the post-acceptance preview source. */
function renderProjectedSourceSegments(text, from, env, mode = 'code', sourceEnd = from + text.length) {
  const projection = env.projection;
  const sourceAt = offset => from + Math.round(offset / (text.length || 1) * (sourceEnd - from));
  const textAt = offset => Math.round((offset - from) / ((sourceEnd - from) || 1) * text.length);
  const relevant = projection.edits.filter(edit => edit.previewFrom === edit.previewTo
    ? edit.previewFrom >= from && edit.previewFrom <= sourceEnd
    : edit.previewFrom < sourceEnd && edit.previewTo > from);
  const points = new Set([0, text.length]);
  for (const edit of relevant) {
    points.add(clamp(textAt(Math.max(from, Math.min(sourceEnd, edit.previewFrom))), 0, text.length));
    points.add(clamp(textAt(Math.max(from, Math.min(sourceEnd, edit.previewTo))), 0, text.length));
  }
  const cuts = [...points].sort((left, right) => left - right);
  let html = '';
  for (let index = 0; index < cuts.length - 1; index += 1) {
    const start = cuts[index], end = cuts[index + 1];
    const previewFrom = sourceAt(start), previewTo = sourceAt(end);
    for (const edit of relevant) {
      if (!env.deletedEdits.has(edit.id) && edit.expected && edit.previewFrom < previewTo && edit.previewTo > previewFrom) {
        html += projectedDeletion(edit, mode);
        env.deletedEdits.add(edit.id);
      }
      if (edit.previewFrom === edit.previewTo && edit.expected && edit.previewFrom === previewFrom && !env.deletedEdits.has(edit.id)) {
        html += projectedDeletion(edit, mode);
        env.deletedEdits.add(edit.id);
      }
    }
    const raw = text.slice(start, end);
    const edit = relevant.find(item => item.previewFrom < item.previewTo && item.previewFrom < previewTo && item.previewTo > previewFrom);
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
    if (edit.previewFrom === edit.previewTo && edit.expected && edit.previewFrom === sourceEnd && !env.deletedEdits.has(edit.id)) {
      html += projectedDeletion(edit, mode);
      env.deletedEdits.add(edit.id);
    }
  }
  return html;
}

/** Render source-backed text with the same interval logic in prose and code. */
function renderSourceSegments(text, from, suggestions, { sourceEnd = from + text.length, mode = 'code', showDeletedWhitespace = false, sourceOffset = 0 } = {}) {
  const sourceLength = sourceEnd - from;
  const sourceAt = offset => from + Math.round(offset / (text.length || 1) * sourceLength);
  const textAt = offset => sourceLength === text.length ? offset - from : Math.round((offset - from) / (sourceLength || 1) * text.length);
  const relevant = suggestions.filter(item => item.from === item.to
    ? item.from >= from && item.from <= sourceEnd
    : item.from < sourceEnd && item.to > from);
  const points = new Set([0, text.length]);
  for (const item of relevant) {
    points.add(clamp(textAt(Math.max(from, Math.min(sourceEnd, item.from))), 0, text.length));
    points.add(clamp(textAt(Math.max(from, Math.min(sourceEnd, item.to))), 0, text.length));
  }
  const cuts = [...points].sort((left, right) => left - right);
  let html = '';
  for (let index = 0; index < cuts.length - 1; index += 1) {
    const start = cuts[index], end = cuts[index + 1];
    const sourceFrom = sourceAt(start), sourceTo = sourceAt(end);
    for (const item of relevant.filter(entry => entry.from === entry.to && textAt(entry.from) === start)) html += insertedText(item, mode);
    const suggestion = relevant.find(item => item.from < item.to && item.from < sourceTo && item.to > sourceFrom);
    const raw = text.slice(start, end);
    const content = suggestion && showDeletedWhitespace && !raw.trim() ? sourceTextForDisplay(raw) : escapeHtml(raw);
    html += suggestion
      ? `<del class="space-src space-suggestion-delete" data-src-from="${sourceOffset + sourceFrom}" data-src-to="${sourceOffset + sourceTo}" data-suggestion-id="${suggestionId(suggestion)}">${content}</del>`
      : `<span class="space-src" data-src-from="${sourceOffset + sourceFrom}" data-src-to="${sourceOffset + sourceTo}">${content}</span>`;
    for (const item of relevant.filter(entry => entry.from < entry.to && entry.replacement && entry.to > sourceFrom && entry.to <= sourceTo)) html += insertedText(item, mode);
  }
  for (const item of relevant.filter(entry => entry.from === entry.to && textAt(entry.from) === text.length)) html += insertedText(item, mode);
  return html;
}

markdown.renderer.rules.code_inline = (tokens, index, options, env) => {
  const token = tokens[index];
  const range = token.meta?.spaceSrc;
  if (env.projection && range) return `<code class="space-inline-code">${renderProjectedSourceSegments(token.content, range.from, env, 'code', range.to)}</code>`;
  if (!range || !hasSuggestionInRange(range.from,range.to,env.suggestions)) {
    const data=range?` data-src-from="${range.from}" data-src-to="${range.to}"`:'';
    return `<code class="space-src space-inline-code"${data}>${escapeHtml(token.content)}</code>`;
  }
  return `<code class="space-inline-code">${renderSourceText(token.content,range.from,env.suggestions,'code',env.sourceOffset||0)}</code>`;
};

markdown.renderer.rules.fence = (tokens, index, options, env) => {
  const token = tokens[index];
  const info = token.info ? markdown.utils.unescapeAll(token.info).trim() : '';
  const language = info.split(/\s+/g)[0];
  const range = token.meta?.spaceSrc;
  const languageClass = language ? ` class="language-${escapeHtml(language)} space-src"` : ' class="space-src"';
  if (env.projection && range) {
    return `<pre class="space-code-block"><code${languageClass}>${renderProjectedSourceSegments(token.content, range.from, env, 'code', range.to)}</code></pre>\n`;
  }
  if (env.projection && range) {
    return `<pre class="space-code-block"><code${languageClass}>${renderProjectedSourceSegments(token.content, range.from, env, 'code')}</code></pre>\n`;
  }
  if (!range || !hasSuggestionInRange(range.from,range.to,env.suggestions)) {
    const data=range?` data-src-from="${range.from}" data-src-to="${range.to}"`:'';
    return `<pre class="space-code-block"><code${languageClass}${data}>${escapeHtml(token.content)}${token.meta?.spaceAfterCodeHtml || ''}</code></pre>\n`;
  }
  return `<pre class="space-code-block"><code${languageClass}>${renderSourceText(token.content,range.from,env.suggestions,'code',env.sourceOffset||0)}${token.meta?.spaceAfterCodeHtml || ''}</code></pre>\n`;
};

markdown.renderer.rules.code_block = (tokens, index, options, env) => {
  const token = tokens[index];
  const lines = token.meta?.spaceLines;
  if (env.projection && lines?.length) {
    const body = lines.map(line => renderProjectedSourceSegments(line.text, line.from, env, 'code', line.to)).join('');
    return `<pre class="space-code-block"><code class="space-src">${body}</code></pre>\n`;
  }
  if (lines?.length) {
    if (!lines.some(line=>hasSuggestionInRange(line.from,line.to,env.suggestions))) {
      const body=lines.map(line=>`<span class="space-src" data-src-from="${line.from}" data-src-to="${line.to}">${escapeHtml(line.text)}</span>`).join('');
      return `<pre class="space-code-block"><code class="space-src">${body}${token.meta?.spaceAfterCodeHtml || ''}</code></pre>\n`;
    }
    const body = lines.map(line => renderSourceText(line.text,line.from,env.suggestions,'code',env.sourceOffset||0)).join('');
    return `<pre class="space-code-block"><code class="space-src">${body}${token.meta?.spaceAfterCodeHtml || ''}</code></pre>\n`;
  }
  return `<pre class="space-code-block"><code class="space-src">${escapeHtml(token.content)}${token.meta?.spaceAfterCodeHtml || ''}</code></pre>\n`;
};

function renderSourceText(text, from, suggestions, mode = 'code', sourceOffset = 0) {
  return renderSourceSegments(text, from, suggestions, { mode, sourceOffset });
}

function hasSuggestionInRange(from,to,suggestions) {
  return suggestions.some(item=>item.from===item.to?item.from>=from&&item.from<=to:item.from<to&&item.to>from);
}

markdown.renderer.rules.table_open = (tokens, index) =>
  `<div class="milkdown-table-block space-table-wrap"><table>\n${tokens[index].meta?.spaceAfterHtml || ''}`;
markdown.renderer.rules.table_close = (tokens, index) =>
  (tokens[index].meta?.spaceAfterHtml || '') + '</table></div>\n';

/**
 * Render Markdown and annotate text/code nodes with their source ranges.
 * Raw HTML stays escaped; callers keep using a single sanitised HTML insertion.
 * @param {string} source - accepted Markdown source.
 * @returns {string} escaped HTML with `data-src-from` / `data-src-to` markers.
 */
export function renderMarkdown(source, suggestions = []) {
  const active = suggestions.filter(item => item.status === 'pending' || item.status === 'conflicted');
  if (active.some(item => item.status === 'conflicted')) {
    const tokens = markdown.parse(source, {});
    joinEmptyOrderedListWithFollowingBlock(tokens);
    annotateTokens(tokens, source);
    placeUnmappedSuggestions(tokens, source, active);
    return markdown.renderer.render(tokens, markdown.options, { suggestions: active });
  }
  const projection = createReviewProjection(source, active);
  if (projection.edits.length !== active.length) {
    const tokens = markdown.parse(source, {});
    joinEmptyOrderedListWithFollowingBlock(tokens);
    annotateTokens(tokens, source);
    placeUnmappedSuggestions(tokens, source, active);
    return markdown.renderer.render(tokens, markdown.options, { suggestions: active });
  }
  const tokens = markdown.parse(projection.source, {});
  joinEmptyOrderedListWithFollowingBlock(tokens);
  annotateTokens(tokens, projection.source);
  placeProjectionFallbacks(tokens, projection);
  const env = { projection, deletedEdits: new Set(), insertedEdits: new Set() };
  const html = markdown.renderer.render(tokens, markdown.options, env);
  const missingBlockDeletes = projection.edits.filter(item => item.expected && !item.replacement
    && !env.deletedEdits.has(item.id) && isBlockMarkdown(item.expected));
  if (!missingBlockDeletes.length) return html;
  attachDeletedBlocks(tokens, missingBlockDeletes);
  return markdown.renderer.render(tokens, markdown.options, env);
}

const suggestionId = item => escapeHtml(item.id);

function listItemsForInsertion(replacement) {
  const lines=replacement.split(/\r?\n/).map(line=>line.replace(/^(?:\s*>\s*)+/,''));
  const roots=[],stack=[];
  for(const line of lines){
    if(!line.trim())continue;
    const match=line.match(/^(\s*)([-+*]|\d+[.)])\s+(.+)$/);
    if(match){
      const item={text:match[3],level:match[1].replace(/\t/g,'  ').length,ordered:/^\d/.test(match[2]),children:[]};
      while(stack.length&&stack.at(-1).level>=item.level)stack.pop();
      if(stack.length)stack.at(-1).children.push(item);else roots.push(item);
      stack.push(item);
    }
    else if(stack.length)stack.at(-1).text+=`\n${line.trim()}`;
    else return null;
  }
  return roots.length?roots:null;
}

function renderListItems(items,suggestionId,point=null){
  let first=true;
  const render=item=>{
    const anchor=point&&first?point:`data-suggestion-id="${suggestionId}"`;
    first=false;
    const nested=item.children.length?`<${item.children[0].ordered?'ol':'ul'}>${item.children.map(render).join('')}</${item.children[0].ordered?'ol':'ul'}>`:'';
    return `<li class="space-suggestion-insert-block"><ins class="space-suggestion-insert" ${anchor}>${inlineMarkdown(item.text)}</ins>${nested}</li>`;
  };
  return items.map(render).join('');
}

function splitTableRow(line) {
  const value=line.trim().replace(/^\|/,'').replace(/\|$/,'');
  const cells=[];let cell='',escaped=false,codeTicks=0;
  for(let index=0;index<value.length;index+=1){
    const character=value[index];
    if(character==='`'&&!escaped){let end=index;while(value[end+1]==='`')end+=1;const run=end-index+1;codeTicks=codeTicks===0?run:codeTicks===run?0:codeTicks;cell+=value.slice(index,end+1);index=end;continue;}
    if(character==='|'&&!escaped&&codeTicks===0){cells.push(cell.trim());cell='';continue;}
    cell+=character;
    if(character==='\\'&&!escaped)escaped=true;else escaped=false;
  }
  cells.push(cell.trim());
  return cells.length>1?cells:null;
}

function tableRowsForInsertion(replacement) {
  const lines=replacement.split(/\r?\n/).filter(line=>line.trim());
  if(!lines.length||lines.some(line=>!line.trim().startsWith('|')))return null;
  const rows=lines.map(splitTableRow);
  return rows.every(row=>row?.length>1)?rows:null;
}

function replacementStructure(text) {
  const list = listItemsForInsertion(text);
  if (list?.length) return { kind: 'list', items: list };
  const rows = tableRowsForInsertion(text);
  if (rows?.length) return { kind: 'table', rows };
  return null;
}

function sourceTextForDisplay(text) {
  if (!text) return '';
  const whitespaceOnly = !text.trim();
  return escapeHtml(text)
    .replace(/\t/g, whitespaceOnly ? '⇥' : '\t')
    .replace(/ /g, whitespaceOnly ? '·' : ' ')
    .replace(/\r?\n/g, '↵<br>');
}

function tokenSourceRanges(tokens) {
  return tokens.flatMap(token => {
    if (token.type === 'inline') return (token.children || []).flatMap(child => [
      ...(child.meta?.spaceRuns || []),
      ...(child.meta?.spaceSrc ? [child.meta.spaceSrc] : []),
    ]);
    if (token.meta?.spaceSrc) return [token.meta.spaceSrc];
    return token.meta?.spaceLines || [];
  });
}

function suggestionIsRendered(item, ranges) {
  return item.from === item.to
    ? ranges.some(range => item.from >= range.from && item.from <= range.to)
    : ranges.some(range => item.from < range.to && item.to <= range.to && item.to > range.from);
}

function pairTokenBlocks(tokens) {
  const stack = [];
  const closeByOpen = new Map();
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].nesting === 1) stack.push(index);
    if (tokens[index].nesting === -1) {
      const open = stack.pop();
      if (open !== undefined) closeByOpen.set(open, index);
    }
  }
  return closeByOpen;
}

function tokenContains(token, item) {
  const range = token.meta?.spaceBlockRange;
  if (!range) return false;
  return item.from === item.to
    ? item.from >= range.from && item.from <= range.to
    : item.from < range.to && item.to > range.from;
}

function tableInsertionMarkup(rows, item) {
  const id = suggestionId(item);
  const point = `data-src-from="${item.from}" data-src-to="${item.to}" data-suggestion-id="${id}"`;
  return rows.map((cells, rowIndex) => `<tr class="space-suggestion-insert-row">${cells.map((cell, cellIndex) => {
    const anchor = rowIndex === 0 && cellIndex === 0 ? point : `data-suggestion-id="${id}"`;
    return `<td><ins class="space-suggestion-insert" ${anchor}>${inlineMarkdown(cell)}</ins></td>`;
  }).join('')}</tr>`).join('');
}

function fallbackMarkup(item, source, hasVisibleDeletion) {
  const id = suggestionId(item);
  const structure = replacementStructure(item.replacement || '');
  if (structure?.kind === 'list') {
    const point = item.from === item.to ? `data-src-from="${item.from}" data-src-to="${item.to}" data-suggestion-id="${id}"` : null;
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
function placeUnmappedSuggestions(tokens, source, suggestions) {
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
        if (tokens[index].type !== 'ordered_list_open') continue;
        const closeIndex = closeByOpen.get(index);
        if (closeIndex === undefined) continue;
        const markerLineStart = trailingEmptyOrderedMarker.index
          + (trailingEmptyOrderedMarker[0].startsWith('\n') ? 1 : 0);
        const markerLine = source.slice(0, markerLineStart).split(/\r?\n/).length - 1;
        const itemOpen = tokens.findLastIndex((token, position) => position < closeIndex
          && token.type === 'list_item_open' && token.map?.[0] === markerLine);
        if (itemOpen < index) continue;
        tokens[itemOpen].meta = { ...(tokens[itemOpen].meta || {}), spaceAfterHtml: markup };
        break;
      }
      if (tokens.some(token => token.type === 'inline' && token.meta?.spaceReviewInserted)) continue;
    }
    if (item.from === item.to && structure?.kind === 'table'
      && attachInsertedTableRows(tokens, source, item, structure.rows, closeByOpen)) continue;
    if (suggestionIsRendered(item, ranges)) continue;
    const blockType = structure?.kind === 'table' ? 'tr_open' : structure?.kind === 'list' ? 'list_item_open' : null;
    const blockOpen = blockType ? tokens.findIndex(token => token.type === blockType && tokenContains(token, item)) : -1;
    const blockClose = blockOpen >= 0 ? closeByOpen.get(blockOpen) : undefined;
    const inlineIndex = tokens.findIndex(token => token.type === 'inline' && tokenContains(token, item));
    const nearestInline = inlineIndex >= 0 ? inlineIndex : tokens.findIndex(token => token.type === 'inline');
    const codeIndex = tokens.findIndex(token => ['fence', 'code_block'].includes(token.type) && tokenContains(token, item));
    const hasVisibleDeletion = item.from < item.to && ranges.some(range => item.from < range.to && item.to > range.from);
    const markup = fallbackMarkup(item, source, hasVisibleDeletion);
    let targetIndex = blockClose ?? (codeIndex >= 0 ? codeIndex : nearestInline);
    if (targetIndex < 0) continue;
    let target = tokens[targetIndex];
    if (target.type === 'inline') {
      const children = target.children || [];
      const mappedChildren = children.flatMap((child, index) => {
        const childRanges = child.meta?.spaceRuns || (child.meta?.spaceSrc ? [child.meta.spaceSrc] : []);
        return child.type === 'text' && childRanges.length ? [{ child, index, ranges: childRanges }] : [];
      });
      let anchor;
      let edge;
      if (hasVisibleDeletion) {
        const overlap = mappedChildren.filter(entry => entry.ranges.some(range => item.from < range.to && item.to > range.from)).at(-1);
        if (overlap) { anchor = overlap.child; edge = 'spaceAfterHtml'; }
      } else if (mappedChildren.length) {
        const previous = mappedChildren.filter(entry => entry.ranges.some(range => range.to <= item.from)).at(-1);
        if (previous) { anchor = previous.child; edge = 'spaceAfterHtml'; }
        else { anchor = mappedChildren[0].child; edge = 'spaceBeforeHtml'; }
      }
      if (anchor) {
        anchor.meta = { ...(anchor.meta || {}), [edge]: `${anchor.meta?.[edge] || ''}${markup}` };
        continue;
      }
      const blockIndex = hasVisibleDeletion ? targetIndex + 1 : targetIndex - 1;
      const block = tokens[blockIndex];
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
    target.meta = { ...(target.meta || {}), [property]: `${target.meta?.[property] || ''}${codeMarkup}` };
  }
}
