/**
 * Host-neutral CoSpace agent-tool specifications.
 *
 * One module owns every tool's description, zod input schema, annotations, and
 * execution body, so the MCP facade (`server.ts`) and a host's native tool
 * registry expose the same contract from the same source. Execution returns
 * plain JSON values and throws for failures; each transport decides how to
 * present them. Nothing here imports a transport SDK or names a host.
 * @module
 */
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { createId } from '@cospace/id';
import { TOOL } from '../agent-contract/src/index.ts';
import { safeErrorCode, safeFaultDomain, isKnownReviewError } from '../diagnostics/src/index.ts';
import { validateReviewApiResult } from '@cospace/adapter-contract';
import type { SuggestionBatchInput, SuggestionInput, SuggestionStatus } from '@cospace/review-core';
import { requireVersion, page, readRange, findMatches } from './document-tools.ts';
import type { ReviewToolService } from './service.ts';
import {
  MCP_DEFAULT_CASE_SENSITIVE,
  MCP_DEFAULT_LIMIT,
  MCP_DEFAULT_SUGGESTION_STATUS,
  MCP_TOOL_DEFINITIONS,
  mcpBatchItemSchema,
  type McpReadOnlyAnnotations,
} from './tool-contract.ts';

type ToolInput = Record<string, unknown>;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const invalidInput = (): never => {
  throw Object.assign(new Error('Invalid tool arguments'), { code: 'INVALID_INPUT' });
};
const requiredString = (args: ToolInput, key: string): string => {
  const value = args[key];
  return typeof value === 'string' && value.length > 0 ? value : invalidInput();
};
const optionalString = (args: ToolInput, key: string): string | undefined => {
  const value = args[key];
  return value === undefined ? undefined : typeof value === 'string' ? value : invalidInput();
};
const requiredNumber = (args: ToolInput, key: string): number => {
  const value = args[key];
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : invalidInput();
};
const optionalNumber = (args: ToolInput, key: string): number | undefined =>
  args[key] === undefined ? undefined : requiredNumber(args, key);
const stringArray = (value: unknown): string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : invalidInput();
const suggestionFilters = [
  'all',
  'pending',
  'accepted',
  'rejected',
  'conflicted',
] as const satisfies readonly (SuggestionStatus | 'all')[];
const isSuggestionFilter = (value: string): value is SuggestionStatus | 'all' =>
  suggestionFilters.some((candidate) => candidate === value);
interface ToolOptions {
  signal?: AbortSignal;
  /** Host/session identity used only when the caller omits an explicit author. */
  defaultAuthor?: string;
}
export interface ToolSpec {
  description: string;
  inputSchema: Record<string, z.ZodType>;
  annotations?: McpReadOnlyAnnotations;
  execute: (args: ToolInput, options?: ToolOptions) => unknown | Promise<unknown>;
}
/** Map an unexpected failure to the public error envelope; unexpected details stay out. */
export function publicError(error: unknown) {
  const code = safeErrorCode(error),
    faultDomain = safeFaultDomain(error);
  const fields = isRecord(error) ? error : {};
  return isKnownReviewError(error)
    ? {
        code,
        faultDomain,
        message:
          typeof fields.message === 'string'
            ? fields.message
            : 'CoSpace could not complete the operation.',
        details:
          fields.details && typeof fields.details === 'object' && !Array.isArray(fields.details)
            ? fields.details
            : {},
      }
    : {
        code: 'INTERNAL',
        faultDomain,
        message: 'CoSpace could not complete the operation.',
        details: {},
      };
}

/** Model-facing text for a thrown failure; the code keeps reasoning precise. */
export function publicErrorMessage(error: unknown) {
  const envelope = publicError(error);
  const parts = [envelope.code, envelope.message];
  if (envelope.details && Object.keys(envelope.details).length > 0)
    parts.push(JSON.stringify(envelope.details));
  return parts.join(': ');
}

export const resolveSpaceRef = (value: string): string => {
  if (!value.startsWith('space:')) return value;
  try {
    return decodeURIComponent(value.slice(6));
  } catch {
    throw Object.assign(new Error('Invalid Space reference'), { code: 'INVALID_INPUT' });
  }
};
const referenceFor = (value: string): string => `space:${encodeURIComponent(value)}`;
const agentComment = (value: unknown) => {
  if (!isRecord(value) || typeof value.id !== 'string') return invalidInput();
  return {
    id: value.id,
    docId: typeof value.docId === 'string' ? value.docId : '',
    quote: typeof value.quote === 'string' ? value.quote : '',
    body: typeof value.body === 'string' ? value.body : '',
    anchor: value.anchor ?? null,
    resolved: value.resolved !== null && typeof value.resolved === 'object',
    status: typeof value.status === 'string' ? value.status : 'unknown',
    stale: value.stale === true,
  };
};

interface FolderRow {
  id: string;
  parentId: string | null;
  name: string;
}
interface FolderPathRow {
  id: string;
  path: string;
}
/** Deterministic code-point order shared with the Rust Companion. */
export const compareUnicodeCodePoints = (left: string, right: string): number => {
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length && rightIndex < right.length) {
    const leftPoint = left.codePointAt(leftIndex) ?? 0;
    const rightPoint = right.codePointAt(rightIndex) ?? 0;
    if (leftPoint !== rightPoint) return leftPoint - rightPoint;
    leftIndex += leftPoint > 0xffff ? 2 : 1;
    rightIndex += rightPoint > 0xffff ? 2 : 1;
  }
  if (leftIndex < left.length) return 1;
  if (rightIndex < right.length) return -1;
  return 0;
};
interface FolderSnapshot {
  treeRevision: number;
  folders: FolderRow[];
  paths: FolderPathRow[];
}
/** Split a slash-separated folder path; null means malformed. */
const folderPathSegments = (value: string): string[] | null => {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === '/') return [];
  const segments = trimmed
    .replace(/^\/+|\/+$/g, '')
    .split('/')
    .map((segment) => segment.trim());
  return segments.some((segment) => segment === '' || segment === '.' || segment === '..')
    ? null
    : segments;
};
/** Build full paths from the flat folder nodes; skip malformed chains. */
const folderPathRows = (folders: FolderRow[]): FolderPathRow[] => {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const rows: FolderPathRow[] = [];
  for (const folder of folders) {
    const names: string[] = [];
    const seen = new Set<string>();
    let current: FolderRow | undefined = folder;
    let valid = true;
    while (current) {
      if (seen.has(current.id)) {
        valid = false;
        break;
      }
      seen.add(current.id);
      names.unshift(current.name);
      if (current.parentId === null) break;
      const parent = byId.get(current.parentId);
      if (!parent) {
        valid = false;
        break;
      }
      current = parent;
    }
    if (valid) rows.push({ id: folder.id, path: names.join('/') });
  }
  return rows.sort((left, right) => compareUnicodeCodePoints(left.path, right.path));
};

function documentFromMarkdown(text: unknown): string {
  if (typeof text !== 'string')
    throw Object.assign(new Error('text must be a string'), { code: 'INVALID_INPUT' });
  return text;
}

/**
 * Build every agent tool as a plain specification.
 * @param service - host-provided typed review service port.
 * @param {object} [options] - surface-specific enrichment.
 * @param {string} [options.reviewUrl] - absolute review UI URL; tools attach a per-document link.
 * @param {(docId: string) => string} [options.documentLinkFor] - host resource link builder.
 * @returns {Map<string, object>} tool name → { description, inputSchema, annotations?, execute }.
 */
export function createToolSpecs(
  service: ReviewToolService,
  {
    reviewUrl,
    documentLinkFor,
  }: { reviewUrl?: string | (() => string); documentLinkFor?: (docId: string) => string } = {},
): Map<string, ToolSpec> {
  const readTarget = async (docId: string, requestedVersion?: number) => {
    const raw = await service.readDocument(resolveSpaceRef(docId));
    const document = validateReviewApiResult('readDocument', raw);
    if (!document)
      throw Object.assign(new Error('Document not found'), {
        code: 'DOCUMENT_NOT_FOUND',
        faultDomain: 'core',
      });
    if (requestedVersion !== undefined) requireVersion(document, requestedVersion);
    return document;
  };
  const readFolderSnapshot = async (): Promise<FolderSnapshot> => {
    const raw = await service.getTreeSnapshot();
    if (
      !isRecord(raw) ||
      typeof raw.treeRevision !== 'number' ||
      !Number.isSafeInteger(raw.treeRevision) ||
      raw.treeRevision < 0 ||
      !Array.isArray(raw.nodes)
    )
      return invalidInput();
    const folders: FolderRow[] = [];
    for (const node of raw.nodes) {
      if (!isRecord(node) || node.kind !== 'folder') continue;
      if (typeof node.id !== 'string' || typeof node.name !== 'string') return invalidInput();
      const parentId =
        node.parentId === null || node.parentId === undefined
          ? null
          : typeof node.parentId === 'string'
            ? node.parentId
            : null;
      folders.push({ id: node.id, parentId, name: node.name });
    }
    return {
      treeRevision: raw.treeRevision,
      folders,
      paths: folderPathRows(folders),
    };
  };
  /** Attach the stable reference plus the surface's review and sidebar links. */
  const enrich = (args: ToolInput, result: unknown) => {
    if (!isRecord(result)) return result;
    const documentReference =
      result.docId ?? args.docId ?? (typeof result.id === 'string' ? result.id : args.id);
    const docId =
      typeof documentReference === 'string'
        ? resolveSpaceRef(documentReference)
        : documentReference;
    if (typeof docId !== 'string' || docId.length === 0) return result;
    const enriched: Record<string, unknown> = {
      ...result,
      reference: result.reference || referenceFor(docId),
    };
    const currentReviewUrl = typeof reviewUrl === 'function' ? reviewUrl() : reviewUrl;
    if (currentReviewUrl) {
      try {
        const url = new URL(currentReviewUrl);
        url.searchParams.set('document', docId);
        enriched.reviewUrl = url.toString();
      } catch {
        /* Preserve the tool result when the host URL is invalid. */
      }
    }
    if (documentLinkFor) {
      try {
        const link = documentLinkFor(docId);
        if (typeof link === 'string' && link) enriched.documentLink = link;
      } catch {
        /* A host-specific link is optional. */
      }
    }
    return enriched;
  };
  /** Wrap one body: enrich success, rethrow failure for the transport to present. */
  const tool = (args: ToolInput, body: unknown) => enrich(args, body);
  const specs = new Map<string, ToolSpec>();
  const contract = new Map(MCP_TOOL_DEFINITIONS.map((definition) => [definition.name, definition]));
  const register = (name: string, execute: ToolSpec['execute']) => {
    const definition = contract.get(name);
    if (!definition) throw new Error(`Missing MCP tool contract for ${name}`);
    specs.set(name, {
      description: definition.description,
      inputSchema: definition.inputSchema,
      ...(definition.annotations ? { annotations: definition.annotations } : {}),
      execute,
    });
  };

  register(TOOL.documentCreate, async (args) => {
    const pathValue = optionalString(args, 'path');
    const parentIdValue = optionalString(args, 'parentId');
    if (pathValue !== undefined && parentIdValue !== undefined) return invalidInput();
    let parentId: string | null = null;
    let path: string | null = null;
    let baseTreeRevision: number | undefined;
    if (pathValue !== undefined) {
      const segments = folderPathSegments(pathValue);
      if (!segments) return invalidInput();
      if (segments.length > 0) {
        const target = segments.join('/');
        const snapshot = await readFolderSnapshot();
        const matches = snapshot.paths.filter((row) => row.path === target);
        if (matches.length === 0)
          throw Object.assign(new Error(`Folder not found: ${target}`), {
            code: 'FOLDER_NOT_FOUND',
            faultDomain: 'core',
            details: { path: target },
          });
        if (matches.length > 1)
          throw Object.assign(new Error(`Folder path is ambiguous: ${target}`), {
            code: 'FOLDER_AMBIGUOUS',
            faultDomain: 'core',
            details: { path: target, candidates: matches.map((row) => row.id) },
          });
        const match = matches[0];
        if (!match) return invalidInput();
        parentId = match.id;
        path = match.path;
        baseTreeRevision = snapshot.treeRevision;
      }
    } else if (parentIdValue !== undefined) {
      const snapshot = await readFolderSnapshot();
      const match = snapshot.paths.find((row) => row.id === parentIdValue);
      if (!match)
        throw Object.assign(new Error('Parent folder was not found'), {
          code: 'FOLDER_NOT_FOUND',
          faultDomain: 'core',
          details: { parentId: parentIdValue },
        });
      parentId = match.id;
      path = match.path;
      baseTreeRevision = snapshot.treeRevision;
    }
    const raw = await service.createDocument({
      content: documentFromMarkdown(requiredString(args, 'text')),
      operationId: optionalString(args, 'operationId') || createId(),
      ...(parentId === null ? {} : { parentId }),
      ...(baseTreeRevision === undefined ? {} : { baseTreeRevision }),
    });
    const result = validateReviewApiResult('createDocument', raw);
    return { ...result, reference: referenceFor(result.id), path, parentId };
  });
  register(TOOL.documentRead, async (args) => {
    const rawId = requiredString(args, 'id');
    const from = optionalNumber(args, 'from');
    const to = optionalNumber(args, 'to');
    if ((from === undefined) !== (to === undefined)) return invalidInput();
    const requestedVersion = optionalNumber(args, 'version');
    if (from !== undefined && requestedVersion === undefined) return invalidInput();
    const document = await readTarget(rawId, requestedVersion);
    const docId = resolveSpaceRef(rawId);
    if (from !== undefined && to !== undefined) {
      return {
        docId,
        version: document.version,
        from,
        to,
        content: readRange(document.content, from, to),
      };
    }
    const preferences = await service.readCollaboration(docId);
    return {
      ...document,
      comments: document.comments.map(agentComment),
      collaboration: {
        instructions: [preferences.global?.content, preferences.document?.content]
          .filter(Boolean)
          .join('\n\n'),
      },
    };
  });
  register(TOOL.documentFind, async (args) => {
    const rawDocId = requiredString(args, 'docId');
    const document = await readTarget(rawDocId, requiredNumber(args, 'version'));
    const docId = resolveSpaceRef(rawDocId);
    const rest = {
      limit: optionalNumber(args, 'limit'),
      cursor: optionalString(args, 'cursor'),
      query: requiredString(args, 'query'),
      caseSensitive:
        args.caseSensitive === undefined
          ? undefined
          : typeof args.caseSensitive === 'boolean'
            ? args.caseSensitive
            : invalidInput(),
    };
    const fingerprint = [docId, document.version, rest.query, rest.caseSensitive];
    let searchCursor = 0;
    if (rest.cursor) {
      let state;
      try {
        const parsed: unknown = JSON.parse(Buffer.from(rest.cursor, 'base64url').toString('utf8'));
        if (!isRecord(parsed)) throw new TypeError('Invalid cursor');
        state = parsed;
      } catch {
        throw Object.assign(new Error('Invalid cursor'), { code: 'INVALID_CURSOR' });
      }
      if (
        typeof state.fingerprint !== 'string' ||
        typeof state.offset !== 'number' ||
        state.fingerprint !==
          createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex') ||
        !Number.isSafeInteger(state.offset) ||
        state.offset < 0 ||
        state.offset > document.content.length
      )
        throw Object.assign(new Error('Invalid cursor'), { code: 'INVALID_CURSOR' });
      searchCursor = state.offset;
    }
    const result = findMatches(
      document.content,
      rest.query,
      rest.caseSensitive ?? MCP_DEFAULT_CASE_SENSITIVE,
      {
        limit: rest.limit ?? MCP_DEFAULT_LIMIT,
        cursor: searchCursor,
      },
    );
    const nextCursor =
      result.nextCursor === null
        ? undefined
        : Buffer.from(
            JSON.stringify({
              fingerprint: createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex'),
              offset: result.nextCursor,
            }),
          ).toString('base64url');
    return {
      docId: resolveSpaceRef(docId),
      version: document.version,
      items: result.items,
      ...(nextCursor ? { nextCursor } : {}),
    };
  });
  register(TOOL.folderList, async (args) => {
    const snapshot = await readFolderSnapshot();
    const rest = { limit: optionalNumber(args, 'limit'), cursor: optionalString(args, 'cursor') };
    return {
      treeRevision: snapshot.treeRevision,
      ...page(snapshot.paths, rest, [snapshot.treeRevision, snapshot.paths]),
    };
  });
  register(TOOL.commentList, async (args) => {
    const rawDocId = requiredString(args, 'docId');
    const document = await readTarget(rawDocId);
    const ids = args.commentIds === undefined ? undefined : stringArray(args.commentIds);
    const commentStatus = optionalString(args, 'status');
    const comments = document.comments
      .map(agentComment)
      .filter(
        (comment: ReturnType<typeof agentComment>) =>
          (!ids || ids.includes(comment.id)) &&
          (!commentStatus || comment.status === commentStatus),
      );
    const docId = rawDocId;
    const rest = { limit: optionalNumber(args, 'limit'), cursor: optionalString(args, 'cursor') };
    return {
      docId: resolveSpaceRef(docId),
      version: document.version,
      // The page carries at most `limit` rows; report the full filtered
      // result so a card does not present the page size as the total.
      total: comments.length,
      pending: comments.filter((comment) => comment.status === 'pending').length,
      ...page(comments, rest, [docId, ids, commentStatus, comments]),
    };
  });
  register(TOOL.suggest, async (args, options) => {
    const target = resolveSpaceRef(requiredString(args, 'docId'));
    const commentId = optionalString(args, 'commentId');
    const explicitAuthor = optionalString(args, 'author');
    const author = explicitAuthor || options?.defaultAuthor;
    const input: SuggestionInput = {
      docId: target,
      baseVersion: requiredNumber(args, 'baseVersion'),
      from: requiredNumber(args, 'from'),
      to: requiredNumber(args, 'to'),
      expected: typeof args.expected === 'string' ? args.expected : invalidInput(),
      replacement: typeof args.replacement === 'string' ? args.replacement : invalidInput(),
      operationId: optionalString(args, 'operationId') || createId(),
      ...(author ? { author } : {}),
      ...(optionalString(args, 'explanation')
        ? { explanation: optionalString(args, 'explanation') }
        : {}),
    };
    return service.propose(commentId ? { ...input, commentId } : input);
  });
  register(TOOL.suggestionList, async (args) => {
    const status = optionalString(args, 'status') ?? MCP_DEFAULT_SUGGESTION_STATUS;
    if (!isSuggestionFilter(status)) return invalidInput();
    const result = await service.listSuggestions(
      resolveSpaceRef(requiredString(args, 'docId')),
      status,
    );
    if (result === null)
      throw Object.assign(new Error('Document not found'), {
        code: 'DOCUMENT_NOT_FOUND',
        faultDomain: 'core',
      });
    if (!isRecord(result) || typeof result.id !== 'string' || !Array.isArray(result.suggestions))
      return invalidInput();
    const wanted = args.suggestionId;
    const suggestions =
      wanted === undefined
        ? result.suggestions
        : result.suggestions.filter((item) => isRecord(item) && String(item.id) === String(wanted));
    if (wanted !== undefined && suggestions.length === 0)
      throw Object.assign(new Error('Suggestion not found'), { code: 'SUGGESTION_NOT_FOUND' });
    return { ...result, suggestions, reference: referenceFor(result.id) };
  });
  register(TOOL.suggestBatch, async (args, options) => {
    const target = resolveSpaceRef(requiredString(args, 'docId'));
    if (!Array.isArray(args.suggestions)) return invalidInput();
    const suggestions = args.suggestions.map((value) => {
      const item = mcpBatchItemSchema.parse(value);
      const author = item.author || options?.defaultAuthor;
      return {
        ...item,
        ...(author ? { author } : {}),
        operationId: item.operationId || createId(),
      };
    });
    const input: SuggestionBatchInput = {
      docId: target,
      baseVersion: requiredNumber(args, 'baseVersion'),
      suggestions,
      ...(optionalString(args, 'commentId')
        ? { commentId: optionalString(args, 'commentId') }
        : {}),
    };
    return service.proposeBatch(input);
  });
  // Wrap every body once: enrichment on success, raw rethrow on failure.
  const wrapped = new Map<string, ToolSpec>();
  for (const [name, spec] of specs) {
    const schema = z.object(spec.inputSchema);
    wrapped.set(name, {
      ...spec,
      execute: async (args, options) => {
        const parsed = schema.safeParse(args ?? {});
        if (!parsed.success) {
          const details = parsed.error.issues
            .map((issue) => {
              const fieldPath = issue.path.join('.');
              return fieldPath ? `${fieldPath}: ${issue.message}` : issue.message;
            })
            .join(', ');
          throw Object.assign(
            new Error(`Input validation error: Invalid arguments for tool ${name}: ${details}`),
            { code: 'INVALID_INPUT' },
          );
        }
        const parsedArgs = parsed.data as ToolInput;
        return tool(parsedArgs, await spec.execute(parsedArgs, options));
      },
    });
  }
  return wrapped;
}
