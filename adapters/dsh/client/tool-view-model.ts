/**
 * Read one CoSpace MCP tool call into a small view model.
 *
 * MCP results reach the client as text blocks containing the JSON the server
 * returned, so every reader here is defensive: an unparsable payload or an
 * unknown tool yields `null`, and the caller falls back to the generic row.
 */

const PENDING = new Set(['pending', 'conflicted']);
type JsonRecord = Record<string, unknown>;
interface CardChange {
  expected: string | null;
  replacement: string | null;
  explanation: string | null;
}
interface CardQuote {
  quote: string;
  body: string;
}
export interface ToolModel {
  kind: string;
  titleKey: string;
  size?: 'large';
  failed?: boolean;
  docId?: string | null;
  title?: string | null;
  version?: number | null;
  pending?: number | null;
  comments?: number | null;
  total?: number | null;
  expected?: string | null;
  replacement?: string | null;
  suggestionId?: string | null;
  preview?: string | null;
  changes?: CardChange[];
  quotes?: CardQuote[];
  count?: number | null;
}

/**
 * Parse the first object payload of an MCP result.
 * @param {Array<object>} content - result content blocks.
 * @returns {object|null} the payload, or null when no block holds JSON.
 */
export function toolResultPayload(content: unknown): JsonRecord | null {
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue;
    let value: unknown;
    try {
      value = JSON.parse(block.text);
    } catch {
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as JsonRecord;
  }
  return null;
}

/**
 * Parse a tool call's raw argument JSON; a partial stream yields null.
 * @param {string} argsRaw - JSON text of the call arguments.
 * @returns {object|null} the arguments, or null while they are incomplete.
 */
export function toolArgs(argsRaw: unknown): JsonRecord | null {
  if (typeof argsRaw !== 'string' || argsRaw.trim() === '') return null;
  try {
    const value = JSON.parse(argsRaw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

const visibleText = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
const isRecord = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const pendingCount = (value: unknown): number | null =>
  Array.isArray(value)
    ? value.filter(
        (item: unknown) =>
          !!item && typeof item === 'object' && PENDING.has(String((item as JsonRecord).status)),
      ).length
    : null;
const versionOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const previewOf = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  // A created document's first heading is already the card subtitle; preview
  // the body instead of repeating the title. A heading-only document keeps its
  // heading as the preview.
  const body = value.replace(/^\s*#{1,6}[ \t]+[^\n]*(?:\r?\n|$)/, '');
  const source = body.trim() === '' ? value.replace(/^#{1,6}[ \t]+/, '') : body;
  const text = source
    .replace(/^#{1,6}[ \t]+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (text === '') return null;
  return text.length > 180 ? `${text.slice(0, 180)}…` : text;
};
const changeOf = (value: unknown): CardChange | null => {
  if (!isRecord(value)) return null;
  return {
    expected: typeof value.expected === 'string' ? value.expected : null,
    replacement: typeof value.replacement === 'string' ? value.replacement : null,
    explanation: typeof value.explanation === 'string' ? value.explanation : null,
  };
};

/**
 * Build a card's meta chips in display order.
 *
 * A reader reports `null` for "unknown", and a card kind may not carry a field
 * at all; both must be dropped here, because a `{placeholder}` template turns
 * an `undefined` argument into the literal text "undefined".
 * @param {object|null} model - card model.
 * @returns {Array<{key: string, vars: object}>} chips to render, possibly empty.
 */
export function cardMeta(
  model: ToolModel | null,
): Array<{ key: string; vars: Record<string, string | number> }> {
  if (!model || model.failed) return [];
  const chips: Array<{ key: string; vars: Record<string, string | number> }> = [];
  if (model.version !== null && model.version !== undefined)
    chips.push({ key: 'tool.version', vars: { version: model.version } });
  if (model.pending !== null && model.pending !== undefined)
    chips.push({ key: 'tool.pending', vars: { count: model.pending } });
  if (model.comments !== null && model.comments !== undefined)
    chips.push({ key: 'tool.comments', vars: { count: model.comments } });
  if (model.total !== null && model.total !== undefined)
    chips.push({ key: 'tool.total', vars: { count: model.total } });
  return chips;
}

/**
 * Read a document call into its card fields.
 * @param {{args: object|null, payload: object|null, isError?: boolean}} input - call data.
 * @returns {object} card model.
 */
export function readDocumentCard({
  args,
  payload,
  isError = false,
}: {
  args: JsonRecord | null;
  payload: JsonRecord | null;
  isError?: boolean;
}): ToolModel {
  if (isError) return { kind: 'document', titleKey: 'tool.read.failed', failed: true };
  const docId =
    visibleText(args?.docId) ??
    visibleText(payload?.docId) ??
    visibleText(payload?.id) ??
    visibleText(args?.id) ??
    null;
  return {
    kind: 'document',
    titleKey: 'tool.read.title',
    docId,
    title: visibleText(payload?.title) ?? docId,
    version: versionOf(payload?.version),
    pending: pendingCount(payload?.suggestions),
    comments: Array.isArray(payload?.comments) ? payload.comments.length : null,
  };
}

/**
 * Read a suggest call into its card fields.
 * @param {{args: object|null, payload: object|null, isError?: boolean}} input - call data.
 * @returns {object} card model.
 */
export function suggestCard({
  args,
  payload,
  isError = false,
}: {
  args: JsonRecord | null;
  payload: JsonRecord | null;
  isError?: boolean;
}): ToolModel {
  if (isError) return { kind: 'suggestion', titleKey: 'tool.suggest.failed', failed: true };
  const docId =
    visibleText(args?.docId) ?? visibleText(payload?.docId) ?? visibleText(payload?.id) ?? null;
  return {
    kind: 'suggestion',
    titleKey: 'tool.suggest.title',
    docId,
    expected: typeof args?.expected === 'string' ? args.expected : null,
    replacement: typeof args?.replacement === 'string' ? args.replacement : null,
    suggestionId: visibleText(payload?.id),
  };
}

/**
 * Read a suggestion-list call into its card fields.
 * @param {{args: object|null, payload: object|null, isError?: boolean}} input - call data.
 * @returns {object} card model.
 */
export function suggestionListCard({
  args,
  payload,
  isError = false,
}: {
  args: JsonRecord | null;
  payload: JsonRecord | null;
  isError?: boolean;
}): ToolModel {
  if (isError) return { kind: 'suggestion-list', titleKey: 'tool.list.failed', failed: true };
  const suggestions = Array.isArray(payload?.suggestions) ? payload.suggestions : null;
  return {
    kind: 'suggestion-list',
    titleKey: 'tool.list.title',
    docId: visibleText(args?.docId) ?? visibleText(payload?.docId) ?? null,
    version: versionOf(payload?.version),
    pending: pendingCount(suggestions),
    total: suggestions === null ? null : suggestions.length,
  };
}

/**
 * Read a create-document result into the large document-event card.
 * @param {{args: object|null, payload: object|null, isError?: boolean}} input - call data.
 * @returns {object} card model.
 */
export function createDocumentCard({
  args,
  payload,
  isError = false,
}: {
  args: JsonRecord | null;
  payload: JsonRecord | null;
  isError?: boolean;
}): ToolModel {
  if (isError) return { kind: 'document-create', titleKey: 'tool.create.failed', failed: true };
  const created = typeof payload?.id === 'string' && payload.id !== '';
  return {
    kind: 'document-create',
    size: 'large',
    titleKey: created ? 'tool.create.doneTitle' : 'tool.create.title',
    docId: visibleText(payload?.id) ?? null,
    title: visibleText(payload?.title) ?? null,
    version: versionOf(payload?.version),
    preview: previewOf(payload?.content) ?? previewOf(args?.text),
  };
}

/**
 * Read a batch suggestion result into the large change-list card.
 * @param {{args: object|null, payload: object|null, isError?: boolean}} input - call data.
 * @returns {object} card model.
 */
export function suggestionBatchCard({
  args,
  payload,
  isError = false,
}: {
  args: JsonRecord | null;
  payload: JsonRecord | null;
  isError?: boolean;
}): ToolModel {
  if (isError) return { kind: 'suggestion-batch', titleKey: 'tool.batch.failed', failed: true };
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const submitted = results.map((result) => (isRecord(result) ? result.suggestion : null));
  const source =
    submitted.length > 0 ? submitted : Array.isArray(args?.suggestions) ? args.suggestions : [];
  const changes = source.map(changeOf).filter((change): change is CardChange => change !== null);
  return {
    kind: 'suggestion-batch',
    size: 'large',
    titleKey: 'tool.batch.title',
    docId: visibleText(payload?.docId) ?? visibleText(args?.docId) ?? null,
    version: versionOf(payload?.baseVersion) ?? versionOf(args?.baseVersion),
    count: source.length,
    changes,
  };
}

/**
 * Read a comment-list result into the large comment card.
 * @param {{args: object|null, payload: object|null, isError?: boolean}} input - call data.
 * @returns {object} card model.
 */
export function commentListCard({
  args,
  payload,
  isError = false,
}: {
  args: JsonRecord | null;
  payload: JsonRecord | null;
  isError?: boolean;
}): ToolModel {
  if (isError) return { kind: 'comment-list', titleKey: 'tool.comments.failed', failed: true };
  const items = Array.isArray(payload?.items) ? payload.items.filter(isRecord) : [];
  return {
    kind: 'comment-list',
    size: 'large',
    titleKey: 'tool.comments.title',
    docId: visibleText(payload?.docId) ?? visibleText(args?.docId) ?? null,
    version: versionOf(payload?.version),
    count: versionOf(payload?.total) ?? items.length,
    pending: versionOf(payload?.pending) ?? pendingCount(items),
    quotes: items.slice(0, 2).map((item) => ({
      quote: typeof item.quote === 'string' ? item.quote : '',
      body: typeof item.body === 'string' ? item.body : '',
    })),
  };
}

const BY_TOOL: Record<
  string,
  (input: { args: JsonRecord | null; payload: JsonRecord | null; isError: boolean }) => ToolModel
> = {
  space_document_create: createDocumentCard,
  space_document_read: readDocumentCard,
  space_suggest: suggestCard,
  space_suggest_batch: suggestionBatchCard,
  space_suggestion_list: suggestionListCard,
  space_comment_list: commentListCard,
};

/**
 * Build the card model for one tool call.
 * @param {string} toolName - model-facing CoSpace tool name.
 * @param {{argsRaw?: string, content?: Array<object>, isError?: boolean}} data - call or result data.
 * @returns {object|null} card model, or null for an unknown tool.
 */
export function toolCardModel(
  toolName: string,
  data: { argsRaw?: string; content?: unknown[]; isError?: boolean } = {},
): ToolModel | null {
  const build = BY_TOOL[toolName];
  if (!build) return null;
  return build({
    args: toolArgs(data.argsRaw),
    payload: toolResultPayload(data.content),
    isError: data.isError === true,
  });
}
