import type { Suggestion } from '@cospace/review-core';
import type { SourceRange } from './markdown-source.ts';

export interface ListItem {
  text: string;
  level: number;
  ordered: boolean;
  children: ListItem[];
}

type ReplacementStructure =
  { kind: 'list'; items: ListItem[] } | { kind: 'table'; rows: string[][] };

export type MarkdownSuggestion = Pick<
  Suggestion,
  'id' | 'status' | 'from' | 'to' | 'expected' | 'replacement' | 'order'
>;

export type ProjectionEdit = MarkdownSuggestion & {
  previewFrom: number;
  previewTo: number;
  previewReplacement?: string;
  projectedKind?: 'ordered-list-item' | 'table-row';
  displayText?: string;
  tableRows?: string[][];
};

export interface ReviewProjection {
  source: string;
  edits: ProjectionEdit[];
  sourceRange(from: number, to: number): SourceRange | null;
}

interface ProjectionChunk {
  kind: 'source';
  projectedFrom: number;
  projectedTo: number;
  sourceFrom: number;
}

/** Apply pending replacements to a preview copy and retain a source map. */
export function createReviewProjection(
  source: string,
  suggestions: MarkdownSuggestion[],
): ReviewProjection {
  const edits = suggestions
    .filter(
      (item) =>
        item.status === 'pending' &&
        Number.isInteger(item.from) &&
        Number.isInteger(item.to) &&
        item.from >= 0 &&
        item.from <= item.to &&
        item.to <= source.length &&
        source.slice(item.from, item.to) === item.expected,
    )
    .toSorted(
      (left, right) =>
        left.from - right.from || left.to - right.to || (left.order || 0) - (right.order || 0),
    );
  const chunks: ProjectionChunk[] = [];
  const projectedEdits: ProjectionEdit[] = [];
  let sourceCursor = 0;
  let projectedCursor = 0;
  let projectedSource = '';
  for (const item of edits) {
    if (item.from < sourceCursor) continue;
    if (item.from > sourceCursor) {
      const text = source.slice(sourceCursor, item.from);
      chunks.push({
        kind: 'source',
        projectedFrom: projectedCursor,
        projectedTo: projectedCursor + text.length,
        sourceFrom: sourceCursor,
      });
      projectedSource += text;
      projectedCursor += text.length;
    }
    const previewFrom = projectedCursor;
    const rawReplacement = item.replacement || '';
    const lineStart = source.lastIndexOf('\n', Math.max(0, item.from - 1)) + 1;
    const listItemPrefix = source
      .slice(lineStart, item.from)
      .match(/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+$/);
    const repeatedListMarker = rawReplacement.match(/^(?:[-+*]|\d+[.)])[ \t]+/);
    const replacement =
      listItemPrefix && repeatedListMarker
        ? rawReplacement.slice(repeatedListMarker[0].length)
        : rawReplacement;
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
    const replacementAfterMarker =
      repeatedOrderedMarker &&
      emptyOrderedMarker &&
      repeatedOrderedMarker[1] === emptyOrderedMarker[1]
        ? replacement.slice(repeatedOrderedMarker[0].length)
        : replacement;
    const joinsEmptyOrderedMarker = Boolean(
      emptyOrderedMarker &&
      (!repeatedOrderedMarker || repeatedOrderedMarker[1] === emptyOrderedMarker[1]) &&
      replacementStructure(replacementAfterMarker)?.kind !== 'list',
    );
    // A model may format the proposed text as a new paragraph with leading
    // blank lines. Once attached to the existing empty list item, those line
    // breaks are separators rather than content and would otherwise leave an
    // empty `5.` line above the suggestion.
    const previewReplacement = joinsEmptyOrderedMarker
      ? replacementAfterMarker.replace(/^(?:[ \t]*\r?\n)+/, '')
      : replacementAfterMarker;
    const beginsWithOrderedMarker =
      item.expected === '' && /^(\d+[.)])[ \t]*\r?\n/.test(previewReplacement);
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
      projectedEdits.push({
        ...item,
        previewFrom,
        previewTo: previewFrom,
        projectedKind: 'ordered-list-item',
        displayText,
      });
      sourceCursor = item.to;
      continue;
    }
    if (joinsEmptyOrderedMarker) {
      // A bare `5.\n` is parsed as an empty list item followed by a paragraph.
      // Put the projected insertion after the marker on the same Markdown line
      // so ProseMirror renders it as the content of item 5.
      const projectedMarker = projectedSource.match(/([ \t]*)(\d+[.)])[ \t]*(?:\r?\n[ \t]*)*$/);
      if (projectedMarker) {
        projectedSource =
          projectedSource.slice(0, -projectedMarker[0].length) +
          `${projectedMarker[1]}${projectedMarker[2]} `;
        projectedCursor +=
          `${projectedMarker[1]}${projectedMarker[2]} `.length - projectedMarker[0].length;
      }
    }
    const structure = replacementStructure(previewReplacement);
    if (item.from === item.to && structure?.kind === 'table') {
      // Keep the source projection valid Markdown. The row is added as a real
      // table row token after parsing, instead of splicing raw pipe syntax into
      // the neighboring paragraph or heading.
      projectedEdits.push({
        ...item,
        previewFrom,
        previewTo: previewFrom,
        projectedKind: 'table-row',
        tableRows: structure.rows,
      });
      sourceCursor = item.to;
      continue;
    }
    projectedSource += inlineOrderedReplacement;
    projectedCursor += inlineOrderedReplacement.length;
    const previewTo = projectedCursor;
    const joinsNextBlock =
      joinsEmptyOrderedMarker &&
      item.to < source.length &&
      !previewReplacement.endsWith('\n') &&
      !source.slice(item.to).startsWith('\n');
    if (joinsNextBlock) {
      projectedSource += '\n';
      projectedCursor += 1;
    }
    projectedEdits.push({
      ...item,
      previewFrom,
      previewTo,
      previewReplacement: inlineOrderedReplacement,
    });
    sourceCursor = item.to;
  }
  if (sourceCursor < source.length) {
    const text = source.slice(sourceCursor);
    chunks.push({
      kind: 'source',
      projectedFrom: projectedCursor,
      projectedTo: projectedCursor + text.length,
      sourceFrom: sourceCursor,
    });
    projectedSource += text;
  }
  return {
    source: projectedSource,
    edits: projectedEdits,
    sourceRange(from, to) {
      const chunk = chunks.find((item) => from >= item.projectedFrom && to <= item.projectedTo);
      return chunk
        ? {
            from: chunk.sourceFrom + from - chunk.projectedFrom,
            to: chunk.sourceFrom + to - chunk.projectedFrom,
          }
        : null;
    },
  };
}

function listItemsForInsertion(replacement: string): ListItem[] | null {
  const lines = replacement.split(/\r?\n/).map((line) => line.replace(/^(?:\s*>\s*)+/, ''));
  const roots: ListItem[] = [],
    stack: ListItem[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const match = line.match(/^(\s*)([-+*]|\d+[.)])\s+(.+)$/);
    if (match) {
      const item: ListItem = {
        text: match[3]!,
        level: match[1]!.replace(/\t/g, '  ').length,
        ordered: /^\d/.test(match[2]!),
        children: [],
      };
      while (stack.length && stack.at(-1)!.level >= item.level) stack.pop();
      if (stack.length) stack.at(-1)!.children.push(item);
      else roots.push(item);
      stack.push(item);
    } else if (stack.length) stack.at(-1)!.text += `\n${line.trim()}`;
    else return null;
  }
  return roots.length ? roots : null;
}

function splitTableRow(line: string): string[] | null {
  const value = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let cell = '',
    escaped = false,
    codeTicks = 0;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === '`' && !escaped) {
      let end = index;
      while (value[end + 1] === '`') end += 1;
      const run = end - index + 1;
      codeTicks = codeTicks === 0 ? run : codeTicks === run ? 0 : codeTicks;
      cell += value.slice(index, end + 1);
      index = end;
      continue;
    }
    if (character === '|' && !escaped && codeTicks === 0) {
      cells.push(cell.trim());
      cell = '';
      continue;
    }
    cell += character;
    if (character === '\\' && !escaped) escaped = true;
    else escaped = false;
  }
  cells.push(cell.trim());
  return cells.length > 1 ? cells : null;
}

function tableRowsForInsertion(replacement: string): string[][] | null {
  const lines = replacement.split(/\r?\n/).filter((line) => line.trim());
  if (!lines.length || lines.some((line) => !line.trim().startsWith('|'))) return null;
  const rows = lines.map(splitTableRow);
  return rows.every((row): row is string[] => Boolean(row && row.length > 1)) ? rows : null;
}

export function replacementStructure(text: string): ReplacementStructure | null {
  const list = listItemsForInsertion(text);
  if (list?.length) return { kind: 'list', items: list };
  const rows = tableRowsForInsertion(text);
  if (rows?.length) return { kind: 'table', rows };
  return null;
}
