import { agentLabelPattern } from '../../agents/label.generated.ts';
import type {
  SuggestionDocumentState,
  Suggestion,
  SuggestionInput,
  DecisionInput,
  SuggestionBatchResult,
} from './model.ts';
import { createReviewId } from './id.ts';
type SuggestionRuleInput = Omit<SuggestionInput, 'docId' | 'operationId'> & {
  operationId?: string;
};

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};
/**
 * Keep a known or third-party label as written; anything unusable becomes the
 * `agent` sentinel so the column always holds a renderable value.
 */
const normalizeAgent = (value: unknown): string => {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return agentLabelPattern.test(key) ? key : 'agent';
};
const normalizeExplanation = (value: unknown): string => {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string')
    return fail('INVALID_INPUT', 'Suggestion explanation must be text');
  const result = value.trim();
  // Public schema limits count Unicode code points, not UTF-16 units.
  if ([...result].length > 200)
    fail('INVALID_INPUT', 'Suggestion explanation must be 200 characters or fewer');
  return result;
};
export function normalizeSuggestionMetadata(
  input: { author?: unknown; explanation?: unknown } = {},
): { author: string; explanation: string } {
  return {
    author: normalizeAgent(input.author),
    explanation: normalizeExplanation(input.explanation),
  };
}
const boundarySafe = (text: string, index: number): boolean =>
  !(
    index > 0 &&
    index < text.length &&
    text.charCodeAt(index - 1) >= 0xd800 &&
    text.charCodeAt(index - 1) <= 0xdbff &&
    text.charCodeAt(index) >= 0xdc00 &&
    text.charCodeAt(index) <= 0xdfff
  );
const overlaps = (from: number, to: number, other: Pick<Suggestion, 'from' | 'to'>): boolean =>
  from === to && other.from === other.to && from === other.from
    ? false
    : from === to
      ? from > other.from && from < other.to
      : other.from === other.to
        ? other.from > from && other.from < to
        : from < other.to && other.from < to;

export function canEditDocument(document: SuggestionDocumentState): boolean {
  return (
    !document.suggestions.some((item) => ['pending', 'conflicted'].includes(item.status)) &&
    !(document.comments ?? []).some((item) =>
      ['pending', 'sending', 'failed', 'unknown'].includes(item.status),
    )
  );
}

export function updateDocumentContent(
  document: SuggestionDocumentState,
  { baseVersion, content }: { baseVersion: number; content: string },
) {
  if (!document || typeof document.content !== 'string' || !Array.isArray(document.suggestions))
    fail('UNSUPPORTED_SCHEMA', 'Document is not compatible with the review model');
  if (typeof content !== 'string' || !Number.isInteger(baseVersion) || baseVersion < 0)
    fail('INVALID_INPUT', 'Document version and content are required');
  if (document.version !== baseVersion) fail('VERSION_CONFLICT', 'Document changed');
  if (!canEditDocument(document))
    fail(
      'EDIT_REQUIRES_UNANNOTATED_DOCUMENT',
      'Direct editing is only available before suggestions or comments exist',
    );
  if (content === document.content)
    return { id: document.id, version: baseVersion, content, unchanged: true };
  document.content = content;
  document.version += 1;
  return { id: document.id, version: document.version, content };
}

export function proposeSuggestion(
  document: SuggestionDocumentState | null,
  input: SuggestionRuleInput,
  {
    createId = createReviewId,
    createdAt = () => new Date().toISOString(),
  }: { createId?: () => string; createdAt?: () => string } = {},
) {
  if (!document) return fail('DOCUMENT_NOT_FOUND', 'Document not found');
  if (typeof document.content !== 'string' || !Array.isArray(document.suggestions))
    return fail('UNSUPPORTED_SCHEMA', 'Document is not compatible with the review model');
  const { baseVersion, from, to, expected, replacement } = input;
  if (!Number.isInteger(baseVersion) || baseVersion < 0 || document.version !== baseVersion)
    fail('VERSION_CONFLICT', 'Document changed');
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    to < from ||
    to > document.content.length ||
    !boundarySafe(document.content, from) ||
    !boundarySafe(document.content, to)
  )
    fail('INVALID_RANGE', 'Invalid text range');
  if (
    typeof expected !== 'string' ||
    typeof replacement !== 'string' ||
    (!expected && !replacement)
  )
    fail('INVALID_INPUT', 'Expected and replacement text are required');
  if (document.content.slice(from, to) !== expected)
    fail('ANCHOR_STALE', 'Expected text does not match the document');
  for (const item of document.suggestions) {
    if (item.status === 'pending' && overlaps(from, to, item))
      fail('OVERLAPPING_SUGGESTION', 'Suggestion overlaps another pending suggestion');
  }
  const order =
    document.suggestions.reduce(
      (max, item) => Math.max(max, Number.isSafeInteger(item.order) ? item.order : 0),
      0,
    ) + 1;
  const suggestion: Suggestion = {
    id: createId(),
    status: 'pending',
    baseVersion,
    from,
    to,
    expected,
    replacement,
    order,
    before: document.content.slice(Math.max(0, from - 32), from),
    after: document.content.slice(to, to + 32),
    ...normalizeSuggestionMetadata(input),
    createdAt: createdAt(),
  };
  document.suggestions.push(suggestion);
  return { docId: document.id, id: suggestion.id, version: document.version, suggestion };
}

export function validateSuggestionBatch(
  suggestions: Array<Omit<SuggestionInput, 'docId' | 'baseVersion'>>,
): Array<Omit<SuggestionInput, 'docId' | 'baseVersion'>> {
  if (!Array.isArray(suggestions) || suggestions.length < 1 || suggestions.length > 50)
    fail('INVALID_INPUT', 'Batch must contain 1 to 50 suggestions');
  const allowed = new Set([
    'from',
    'to',
    'expected',
    'replacement',
    'operationId',
    'author',
    'explanation',
  ]);
  if (
    suggestions.some(
      (item) =>
        !item ||
        typeof item !== 'object' ||
        Array.isArray(item) ||
        Object.keys(item).some((key) => !allowed.has(key)),
    )
  )
    fail('INVALID_INPUT', 'Invalid batch suggestion fields');
  if (
    suggestions.some((item) => typeof item.operationId !== 'string' || !item.operationId) ||
    new Set(suggestions.map((item) => item.operationId)).size !== suggestions.length
  )
    fail('INVALID_INPUT', 'Suggestion operation IDs must be non-empty and unique');
  return suggestions;
}

export function proposeSuggestions(
  document: SuggestionDocumentState,
  {
    baseVersion,
    suggestions,
  }: { baseVersion: number; suggestions: Array<Omit<SuggestionInput, 'docId' | 'baseVersion'>> },
  options?: { createId?: () => string; createdAt?: () => string },
): SuggestionBatchResult {
  validateSuggestionBatch(suggestions);
  const working = structuredClone(document);
  const results = suggestions.map((item, index) => ({
    index,
    operationId: item.operationId,
    success: true as const,
    suggestion: proposeSuggestion(working, { ...item, baseVersion }, options).suggestion,
  }));
  document.suggestions = working.suggestions;
  return { docId: document.id, baseVersion, results };
}

export function validateDecisionBatch(decisions: DecisionInput[]): DecisionInput[] {
  if (!Array.isArray(decisions) || decisions.length < 1 || decisions.length > 50)
    fail('INVALID_INPUT', 'Batch must contain 1 to 50 decisions');
  if (
    new Set(decisions.map((item) => item?.suggestionId)).size !== decisions.length ||
    new Set(decisions.map((item) => item?.operationId)).size !== decisions.length
  )
    fail('INVALID_INPUT', 'Decision suggestion IDs and operation IDs must be unique');
  if (
    decisions.some(
      (item) =>
        typeof item?.docId !== 'string' ||
        !item.docId ||
        !item.operationId ||
        !item.suggestionId ||
        !['accept', 'reject'].includes(item.decision),
    )
  )
    fail('INVALID_INPUT', 'Invalid batch decision');
  if (new Set(decisions.map((item) => item.docId)).size !== 1)
    fail('INVALID_INPUT', 'All decisions must target one document');
  return decisions;
}

export function evaluateSuggestionBatch(
  document: SuggestionDocumentState,
  decisions: DecisionInput[],
) {
  validateDecisionBatch(decisions);
  const working = structuredClone(document);
  const results = decisions.map((item) => applySuggestionDecision(working, item));
  if (results.some((result) => result.status === 'conflicted'))
    fail('DECISION_CONFLICT', 'At least one suggestion changed; review the current document');
  return { document: working, results };
}

export function applySuggestionDecision(
  document: SuggestionDocumentState | null,
  { suggestionId, decision }: Pick<DecisionInput, 'suggestionId' | 'decision'>,
) {
  if (!['accept', 'reject'].includes(decision)) return fail('INVALID_INPUT', 'Invalid decision');
  if (!document) return fail('DOCUMENT_NOT_FOUND', 'Document not found');
  if (typeof document.content !== 'string' || !Array.isArray(document.suggestions))
    return fail('UNSUPPORTED_SCHEMA', 'Document data is not compatible with the review schema');
  const suggestions = document.suggestions;
  const index = suggestions.findIndex((item) => item.id === suggestionId);
  const suggestion = suggestions[index];
  if (!suggestion) return fail('SUGGESTION_NOT_FOUND', 'Suggestion not found');
  if (suggestion.status === 'conflicted') {
    // A conflicted suggestion can no longer be applied, but the user can
    // explicitly close it. Closing changes only the review record: document
    // content and version stay exactly as they are.
    if (decision === 'reject') {
      suggestion.status = 'rejected';
      return { id: suggestion.id, status: 'rejected', version: document.version };
    }
    return { id: suggestion.id, status: 'conflicted', version: document.version };
  }
  if (suggestion.status === 'accepted' || suggestion.status === 'rejected')
    return { id: suggestion.id, status: 'already_decided', version: document.version };
  if (suggestion.status !== 'pending') fail('DECISION_CONFLICT', 'Suggestion is no longer pending');
  if (decision === 'reject') {
    suggestion.status = 'rejected';
    return { id: suggestion.id, status: 'rejected', version: document.version };
  }

  const { from, to, expected, replacement } = suggestion;
  if (
    typeof expected !== 'string' ||
    typeof replacement !== 'string' ||
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    to < from ||
    to > document.content.length
  )
    fail('UNSUPPORTED_SCHEMA', 'Suggestion data is incomplete');
  if (document.content.slice(from, to) !== expected) {
    suggestion.status = 'conflicted';
    return { id: suggestion.id, status: 'conflicted', version: document.version };
  }
  const content = document.content.slice(0, from) + replacement + document.content.slice(to);
  const delta = replacement.length - (to - from);
  const version = document.version + 1;
  suggestion.status = 'accepted';
  document.content = content;
  document.version = version;
  for (let otherIndex = 0; otherIndex < suggestions.length; otherIndex++) {
    const other = suggestions[otherIndex];
    if (!other || otherIndex === index || other.status !== 'pending') continue;
    let nextFrom = other.from;
    let nextTo = other.to;
    let conflict =
      !Number.isInteger(nextFrom) || !Number.isInteger(nextTo) || nextFrom < 0 || nextTo < nextFrom;
    const samePointInsertions = from === to && nextFrom === nextTo && from === nextFrom;
    if (samePointInsertions) {
      if (index < otherIndex) {
        nextFrom += replacement.length;
        nextTo += replacement.length;
      }
    } else if (from < nextTo && nextFrom < to) conflict = true;
    else if (to <= nextFrom) {
      nextFrom += delta;
      nextTo += delta;
    }
    if (!conflict && content.slice(nextFrom, nextTo) === other.expected) {
      other.from = nextFrom;
      other.to = nextTo;
      other.baseVersion = version;
    } else other.status = 'conflicted';
  }
  return {
    id: suggestion.id,
    status: 'accepted',
    version,
    content,
    change: { from, to, insertedLength: replacement.length, suggestionOrder: suggestion.order },
  };
}
