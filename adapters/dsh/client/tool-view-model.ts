/**
 * Read one CoSpace MCP tool call into a small view model.
 *
 * MCP results reach the client as text blocks containing the JSON the server
 * returned, so every reader here is defensive: an unparsable payload or an
 * unknown tool yields `null`, and the caller falls back to the generic row.
 */

const PENDING = new Set(['pending', 'conflicted']);
type JsonRecord = Record<string, unknown>;
interface ToolModel {
  kind: string;
  titleKey: string;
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
const pendingCount = (value: unknown): number | null =>
  Array.isArray(value)
    ? value.filter(
        (item: unknown) =>
          !!item && typeof item === 'object' && PENDING.has(String((item as JsonRecord).status)),
      ).length
    : null;
const versionOf = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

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
  const docId = visibleText(args?.docId) ?? visibleText(payload?.id) ?? null;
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

const BY_TOOL: Record<
  string,
  (input: { args: JsonRecord | null; payload: JsonRecord | null; isError: boolean }) => ToolModel
> = {
  space_document_read: readDocumentCard,
  space_suggest: suggestCard,
  space_suggestion_list: suggestionListCard,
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
