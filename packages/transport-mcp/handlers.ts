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
import { agentLabelPattern, agentLabelMaxLength } from '../agents/label.generated.ts';
import { createHash } from 'node:crypto';
import { createId } from '@cospace/id';
import { TOOL } from '../agent-contract/src/index.ts';
import { safeErrorCode, safeFaultDomain, isKnownReviewError } from '../diagnostics/src/index.ts';
import { validateReviewApiResult } from '../adapter-contract/src/review-api.ts';
import { requireVersion, page, readRange, findMatches } from './document-tools.ts';

const READ_ONLY = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});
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
function invokeService(service: object, methodName: string, args: unknown[]): Promise<unknown> {
  const method: unknown = Reflect.get(service, methodName);
  if (typeof method !== 'function')
    throw Object.assign(new Error(`Review operation ${methodName} is unavailable`), {
      code: 'METHOD_NOT_FOUND',
    });
  return Promise.resolve(Reflect.apply(method, service, args));
}
interface ToolOptions {
  signal?: AbortSignal;
}
export type ToolService = object;
export type CollaborationService = object | null;
export interface ToolSpec {
  description: string;
  inputSchema: Record<string, z.ZodType>;
  annotations?: typeof READ_ONLY;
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
  return rows.sort((left, right) => left.path.localeCompare(right.path));
};

const opId = z
  .string()
  .min(1)
  .max(200)
  .optional()
  .describe('Optional idempotency key; reuse it only to replay an uncertain operation.');
const status = z
  .enum(['all', 'pending', 'accepted', 'rejected', 'conflicted'])
  .optional()
  .describe('Decision status; omit or use "all" for history.');
const id = z.string().min(1).max(200);
/**
 * Self-declared Agent label. It is a display name, never authorization: the
 * companion falls back to its session identity when a call omits it, and an
 * unknown label is shown verbatim rather than being coerced.
 */
const agentLabel = z
  .string()
  .max(agentLabelMaxLength)
  .regex(agentLabelPattern)
  .describe('Calling Agent identity; omit to use the session identity.');
const docId = id.describe('space:<docId> reference or decoded document ID.');
const version = z.number().int().nonnegative();

function documentFromMarkdown(text: unknown): string {
  if (typeof text !== 'string')
    throw Object.assign(new Error('text must be a string'), { code: 'INVALID_INPUT' });
  return text;
}

/**
 * Build every agent tool as a plain specification.
 * @param service - Node.js SpaceService.
 * @param collaboration - Node.js collaboration store.
 * @param {object} [options] - surface-specific enrichment.
 * @param {string} [options.reviewUrl] - absolute review UI URL; tools attach a per-document link.
 * @param {(docId: string) => string} [options.documentLinkFor] - host resource link builder.
 * @returns {Map<string, object>} tool name → { description, inputSchema, annotations?, execute }.
 */
export function createToolSpecs(
  service: ToolService,
  collaboration: CollaborationService = null,
  {
    reviewUrl,
    documentLinkFor,
  }: { reviewUrl?: string | (() => string); documentLinkFor?: (docId: string) => string } = {},
): Map<string, ToolSpec> {
  const readPreferences = async (docId: string) => {
    if (typeof Reflect.get(service, 'readInstructions') === 'function') {
      const [global, document] = await Promise.all([
        invokeService(service, 'readInstructions', ['global']),
        docId ? invokeService(service, 'readInstructions', ['document', docId]) : null,
      ]);
      return {
        global: isRecord(global) ? global : null,
        document: isRecord(document) ? document : null,
      };
    }
    if (collaboration && typeof Reflect.get(collaboration, 'readInstructions') === 'function') {
      const result = await invokeService(collaboration, 'readInstructions', [docId]);
      return isRecord(result) ? result : null;
    }
    return null;
  };
  const readTarget = async (docId: string, requestedVersion?: number) => {
    const method =
      typeof Reflect.get(service, 'readReviewDocument') === 'function'
        ? 'readReviewDocument'
        : 'readDocument';
    const raw = await invokeService(service, method, [resolveSpaceRef(docId)]);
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
    const method =
      typeof Reflect.get(service, 'getTreeSnapshot') === 'function'
        ? 'getTreeSnapshot'
        : 'readTree';
    const raw = await invokeService(service, method, []);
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

  specs.set(TOOL.documentCreate, {
    description:
      'Create a document from initial CommonMark Markdown. Optionally place it in an existing folder with path or parentId (mutually exclusive); omit both for the root. Returns the generated document ID and space:<id> reference.',
    inputSchema: {
      text: z
        .string()
        .describe(
          'Complete initial Markdown content; include a heading if the document should have a title.',
        ),
      path: z
        .string()
        .max(1000)
        .optional()
        .describe('Slash-separated existing folder path, for example "项目/周报"; omit for root.'),
      parentId: id.optional().describe('Exact folder ID; alternative to path.'),
      operationId: opId,
    },
    async execute(args) {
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
      const raw = await invokeService(service, 'createDocument', [
        {
          content: documentFromMarkdown(requiredString(args, 'text')),
          operationId: optionalString(args, 'operationId') || createId(),
          ...(parentId === null ? {} : { parentId }),
          ...(baseTreeRevision === undefined ? {} : { baseTreeRevision }),
        },
      ]);
      const result = validateReviewApiResult('createDocument', raw);
      return { ...result, reference: referenceFor(result.id), path, parentId };
    },
  });
  specs.set(TOOL.documentRead, {
    annotations: READ_ONLY,
    description:
      'Read the specified document’s accepted Markdown, current version, pending suggestions, and comments. Pass from/to together with version to read a verified UTF-16 source range. Use space_suggestion_list to inspect suggestion decisions.',
    inputSchema: {
      id: docId,
      from: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('Range start (UTF-16); requires to and version.'),
      to: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe('Range end; requires from and version.'),
      version: version.optional().describe('Version to verify; required with from/to.'),
    },
    async execute(args) {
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
      const preferences = await readPreferences(docId);
      return {
        ...document,
        comments: document.comments.map(agentComment),
        collaboration: preferences
          ? {
              instructions: [
                isRecord(preferences.global) ? preferences.global.content : undefined,
                isRecord(preferences.document) ? preferences.document.content : undefined,
              ]
                .filter(Boolean)
                .join('\n\n'),
            }
          : null,
      };
    },
  });
  const paging = {
    limit: z.number().int().min(1).max(100).optional(),
    cursor: z.string().max(1000).optional(),
  };
  specs.set(TOOL.documentFind, {
    annotations: READ_ONLY,
    description:
      'Find literal non-overlapping matches in the specified accepted document at the given version. Returns absolute UTF-16 offsets and bounded context.',
    inputSchema: {
      docId,
      version,
      query: z.string().min(1).max(1000),
      caseSensitive: z.boolean().optional(),
      ...paging,
    },
    async execute(args) {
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
          const parsed: unknown = JSON.parse(
            Buffer.from(rest.cursor, 'base64url').toString('utf8'),
          );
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
      const result = findMatches(document.content, rest.query, rest.caseSensitive ?? true, {
        limit: rest.limit ?? 50,
        cursor: searchCursor,
      });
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
    },
  });
  specs.set(TOOL.folderList, {
    annotations: READ_ONLY,
    description:
      'List folder paths and IDs in the document tree. Paths use "/" between folder names and are case-sensitive. Use a path with space_document_create; omit path to create at the root.',
    inputSchema: { ...paging },
    async execute(args) {
      const snapshot = await readFolderSnapshot();
      const rest = { limit: optionalNumber(args, 'limit'), cursor: optionalString(args, 'cursor') };
      return {
        treeRevision: snapshot.treeRevision,
        ...page(snapshot.paths, rest, [snapshot.treeRevision, snapshot.paths]),
      };
    },
  });
  specs.set(TOOL.commentList, {
    annotations: READ_ONLY,
    description:
      'List comments in the specified document. Omit commentIds to include all comments; optionally filter by IDs or status. Results are paginated. Reading alone does not authorize processing comments.',
    inputSchema: {
      docId,
      commentIds: z.array(id).max(100).optional(),
      status: z.string().max(40).optional(),
      ...paging,
    },
    async execute(args) {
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
    },
  });
  specs.set(TOOL.suggest, {
    description:
      'Submit one suggestion replacing the expected Markdown source in the given UTF-16 range. Use an empty expected string for insertion and an empty replacement for deletion. The source version and expected text must match. Optionally associate the suggestion with a comment using commentId.',
    inputSchema: {
      docId,
      baseVersion: version,
      from: z.number().int().nonnegative(),
      to: z.number().int().nonnegative(),
      expected: z.string(),
      replacement: z.string(),
      explanation: z
        .string()
        .max(200)
        .optional()
        .describe('Brief reason for this suggestion, up to 200 characters.'),
      author: agentLabel.optional(),
      commentId: id
        .optional()
        .describe(
          'Optional comment from space_document_read that this suggestion answers; links it and marks the comment processed.',
        ),
      operationId: opId,
    },
    async execute(args) {
      const target = resolveSpaceRef(requiredString(args, 'docId'));
      const commentId = optionalString(args, 'commentId');
      const input = {
        docId: target,
        baseVersion: requiredNumber(args, 'baseVersion'),
        from: requiredNumber(args, 'from'),
        to: requiredNumber(args, 'to'),
        expected: typeof args.expected === 'string' ? args.expected : invalidInput(),
        replacement: typeof args.replacement === 'string' ? args.replacement : invalidInput(),
        operationId: optionalString(args, 'operationId') || createId(),
        ...(optionalString(args, 'author') ? { author: optionalString(args, 'author') } : {}),
        ...(optionalString(args, 'explanation')
          ? { explanation: optionalString(args, 'explanation') }
          : {}),
      };
      return commentId
        ? invokeService(service, 'proposeWithComment', [{ ...input, commentId }])
        : invokeService(service, 'propose', [input]);
    },
  });
  specs.set(TOOL.suggestionList, {
    annotations: READ_ONLY,
    description:
      'List suggestions for a document with their decision status (pending, accepted, rejected, conflicted). Optionally filter by status or suggestionId.',
    inputSchema: {
      docId,
      status,
      suggestionId: z
        .union([z.number().int().positive(), id])
        .optional()
        .describe('Return only this suggestion.'),
    },
    async execute(args) {
      const status = optionalString(args, 'status') ?? 'all';
      if (!['all', 'pending', 'accepted', 'rejected', 'conflicted'].includes(status))
        return invalidInput();
      const result = await invokeService(service, 'listSuggestions', [
        resolveSpaceRef(requiredString(args, 'docId')),
        status,
      ]);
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
          : result.suggestions.filter(
              (item) => isRecord(item) && String(item.id) === String(wanted),
            );
      if (wanted !== undefined && suggestions.length === 0)
        throw Object.assign(new Error('Suggestion not found'), { code: 'SUGGESTION_NOT_FOUND' });
      return { ...result, suggestions, reference: referenceFor(result.id) };
    },
  });
  const batchItem = z
    .object({
      operationId: opId,
      from: z.number().int().nonnegative(),
      to: z.number().int().nonnegative(),
      expected: z.string().max(100000),
      replacement: z.string().max(100000),
      explanation: z.string().max(200).optional(),
      author: agentLabel.optional(),
    })
    .strict();
  specs.set(TOOL.suggestBatch, {
    description:
      'Submit multiple suggestions atomically: all are committed together or none are. Optionally associate the batch with one comment using commentId.',
    inputSchema: {
      docId,
      baseVersion: version,
      commentId: id
        .optional()
        .describe(
          'Optional comment this batch answers; successful suggestions are associated with it.',
        ),
      suggestions: z.array(batchItem).min(1).max(50),
    },
    async execute(args) {
      const target = resolveSpaceRef(requiredString(args, 'docId'));
      if (!Array.isArray(args.suggestions)) return invalidInput();
      const suggestions = args.suggestions.map((value) => {
        const item = batchItem.parse(value);
        return { ...item, operationId: item.operationId || createId() };
      });
      const input = {
        docId: target,
        baseVersion: requiredNumber(args, 'baseVersion'),
        suggestions,
        ...(optionalString(args, 'commentId')
          ? { commentId: optionalString(args, 'commentId') }
          : {}),
      };
      return invokeService(
        service,
        typeof Reflect.get(service, 'proposeBatchWithComment') === 'function'
          ? 'proposeBatchWithComment'
          : 'proposeBatch',
        [input],
      );
    },
  });
  // Wrap every body once: enrichment on success, raw rethrow on failure.
  const wrapped = new Map<string, ToolSpec>();
  for (const [name, spec] of specs) {
    wrapped.set(name, {
      ...spec,
      execute: async (args, options) => tool(args, await spec.execute(args, options)),
    });
  }
  return wrapped;
}
