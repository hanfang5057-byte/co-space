/** Version of the adapter-to-CoSpace integration contract. */
export const ADAPTER_CONTRACT_VERSION = 2;
export {
  REVIEW_API_VERSION,
  REVIEW_API_METHODS,
  REVIEW_HOST_EXTENSION_METHODS,
  REVIEW_CHANGE_EVENT_TYPES,
  isReviewApiMethod,
  isReviewHostExtensionMethod,
  assertReviewApiMethod,
  assertReviewHostMethod,
  validateReviewApiArgs,
  validateReviewApiResult,
  validateReviewChangeEvent,
  createReviewApi,
} from './review-api.ts';

/**
 * Stable, optional host capabilities. These describe host integration only;
 * the core's document and review operations are exposed separately through
 * its transport API.
 */
export const HOST_CAPABILITIES = Object.freeze([
  'conversation.current.read',
  'conversation.create',
  'conversation.open',
  'conversation.send',
  'conversation.references.insert',
  'conversation.references.render',
  'workspace.list',
  'workspace.select',
  'identity.current.read',
  'navigation.document.open',
  'navigation.deepLink.register',
  'files.export.save',
  'files.import.choose',
  'clipboard.write',
  'clipboard.read',
  'notifications.show',
  'application.lifecycle.observe',
  'application.window.open',
  'application.shortcuts.register',
  'documents.changes.subscribe',
  'runtime.localStorage.choose',
]);

const knownCapabilities = new Set(HOST_CAPABILITIES);

function capabilityList(value: unknown, label: string): Set<HostCapability> {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array`);
  const result = new Set<HostCapability>();
  for (const capability of value) {
    if (typeof capability !== 'string' || !knownCapabilities.has(capability)) {
      throw new TypeError(`Unknown ${label} entry: ${String(capability)}`);
    }
    result.add(capability as HostCapability);
  }
  return result;
}

/**
 * Validate an adapter's static declaration and intersect it with runtime
 * availability. Runtime availability may shrink the declaration, never grow
 * it. Missing runtime entries are unavailable, which makes older hosts safe.
 * @param {{id:string, version:string, contractVersion:number, capabilities:string[]}} declaration
 * @param {string[]} [availableNow]
 * @returns {{id:string, version:string, contractVersion:number, declared:string[], available:string[]}}
 */
export function resolveAdapterCapabilities(
  declaration: AdapterDeclaration,
  availableNow: HostCapability[] = [],
): ResolvedAdapterCapabilities {
  if (!declaration || typeof declaration !== 'object')
    throw new TypeError('Adapter declaration is required');
  if (typeof declaration.id !== 'string' || !/^[a-z][a-z0-9.-]*$/.test(declaration.id)) {
    throw new TypeError('Adapter id must be a lowercase identifier');
  }
  if (typeof declaration.version !== 'string' || declaration.version.length === 0) {
    throw new TypeError('Adapter version is required');
  }
  if (declaration.contractVersion !== ADAPTER_CONTRACT_VERSION) {
    throw new TypeError(`Unsupported adapter contract version: ${declaration.contractVersion}`);
  }
  const declared = capabilityList(declaration.capabilities, 'declared capability');
  const available = capabilityList(availableNow, 'runtime capability');
  return Object.freeze({
    id: declaration.id,
    version: declaration.version,
    contractVersion: declaration.contractVersion,
    declared: Object.freeze([...declared]),
    available: Object.freeze([...declared].filter((capability) => available.has(capability))),
  });
}

/**
 * Require an adapter capability at an optional call site. Callers should
 * choose a documented fallback when this returns false.
 * @param {{available?:string[]}|null|undefined} resolved
 * @param {string} capability
 */
export function supportsCapability(
  resolved: Pick<ResolvedAdapterCapabilities, 'available'> | null | undefined,
  capability: HostCapability,
): boolean {
  return Array.isArray(resolved?.available) && resolved.available.includes(capability);
}

export type HostCapability =
  | 'conversation.current.read'
  | 'conversation.create'
  | 'conversation.open'
  | 'conversation.send'
  | 'conversation.references.insert'
  | 'conversation.references.render'
  | 'workspace.list'
  | 'workspace.select'
  | 'identity.current.read'
  | 'navigation.document.open'
  | 'navigation.deepLink.register'
  | 'files.export.save'
  | 'files.import.choose'
  | 'clipboard.write'
  | 'clipboard.read'
  | 'notifications.show'
  | 'application.lifecycle.observe'
  | 'application.window.open'
  | 'application.shortcuts.register'
  | 'documents.changes.subscribe'
  | 'runtime.localStorage.choose';

export interface AdapterDeclaration {
  id: string;
  version: string;
  contractVersion: 2;
  capabilities: HostCapability[];
}

export interface ResolvedAdapterCapabilities {
  readonly id: string;
  readonly version: string;
  readonly contractVersion: 2;
  readonly declared: readonly HostCapability[];
  readonly available: readonly HostCapability[];
}

export type ReviewApiMethod =
  | 'listSpaces'
  | 'listDocuments'
  | 'getTreeSnapshot'
  | 'getDocumentSummaries'
  | 'createFolder'
  | 'moveNode'
  | 'deleteFolder'
  | 'renameFolder'
  | 'createDocument'
  | 'readDocument'
  | 'readCollaboration'
  | 'saveInstructions'
  | 'deleteDocument'
  | 'decide'
  | 'updateDocument'
  | 'listComments'
  | 'createComment'
  | 'deleteComment';

export type ReviewChangeEvent =
  | { type: 'ready' | 'reset'; cursor?: number; runtimeId?: string }
  | {
      type: 'changed';
      documentId: string;
      revision?: number;
      cursor?: number;
      kinds?: string[];
      deleted?: boolean;
      runtimeId?: string;
    }
  | { type: 'tree.changed'; treeRevision: number; cursor?: number; runtimeId?: string };

export interface ReviewApiRequestMap {
  listSpaces: Record<string, never>;
  listDocuments: Record<string, never>;
  getTreeSnapshot: Record<string, never>;
  getDocumentSummaries: Record<string, never>;
  createFolder: {
    id?: string;
    parentId?: string | null;
    name: string;
    baseTreeRevision: number;
    operationId: string;
  };
  moveNode: {
    nodeId: string;
    parentId: string | null;
    beforeNodeId?: string | null;
    baseTreeRevision: number;
    operationId: string;
  };
  deleteFolder: { nodeId: string; baseTreeRevision: number; operationId: string };
  renameFolder: { nodeId: string; name: string; baseTreeRevision: number; operationId: string };
  createDocument: {
    title?: string;
    content?: string;
    parentId?: string | null;
    baseTreeRevision?: number;
    operationId: string;
  };
  readDocument: { docId: string };
  readCollaboration: { docId?: string };
  saveInstructions: {
    scope: 'global' | 'document';
    docId?: string;
    content: string;
    baseVersion: number;
    operationId: string;
  };
  deleteDocument: { docId: string; baseTreeRevision?: number; operationId: string };
  decide: {
    docId: string;
    suggestionId: string;
    decision: 'accept' | 'reject';
    revision?: number;
    operationId: string;
  };
  updateDocument: { docId: string; baseVersion: number; content: string; operationId: string };
  listComments: { docId: string };
  createComment: {
    docId: string;
    quote: string;
    body: string;
    anchor: { from: number; to: number; version: number };
    revision?: number;
    operationId?: string;
  };
  deleteComment: { docId: string; commentId: string; revision?: number; operationId: string };
}

export interface ReviewDocumentSummary {
  id: string;
  title: string;
  version: number;
  revision?: number;
  pending?: number;
  createdAt?: string | null;
  updatedAt?: string | null;
}
export interface ReviewDocument {
  id: string;
  title: string;
  content: string;
  version: number;
  revision?: number;
  suggestions: Array<{
    id: string;
    status: 'pending' | 'accepted' | 'rejected' | 'conflicted';
    baseVersion: number;
    from: number;
    to: number;
    expected: string;
    replacement: string;
    order: number;
    before?: string;
    after?: string;
    author?: string;
    explanation?: string;
    createdAt?: string | null;
  }>;
  comments: Array<{
    id: string;
    status: 'pending' | 'sending' | 'sent' | 'failed' | 'unknown' | 'processed';
    [key: string]: unknown;
  }>;
  editable?: boolean;
}
export interface ReviewTreeSnapshot {
  documents: ReviewDocumentSummary[];
  nodes: Array<
    | {
        id: string;
        kind: 'folder';
        parentId: string | null;
        name: string;
        sortOrder: number;
        createdAt: string;
        updatedAt: string;
      }
    | {
        id: string;
        kind: 'document';
        documentId: string;
        parentId: string | null;
        sortOrder: number;
        createdAt: string;
        updatedAt: string;
      }
  >;
  treeRevision: number;
}
export interface ReviewMutationReceipt {
  id: string;
  [key: string]: unknown;
}
export interface ReviewCommentResult {
  id: string;
  docId: string;
  quote: string;
  body: string;
  anchor: { from: number; to: number; version: number };
  status: string;
  createdAt?: string | null;
}
export interface ReviewApiResultMap {
  listSpaces: Array<{ id: string; name: string }>;
  listDocuments: ReviewDocumentSummary[];
  getDocumentSummaries: ReviewDocumentSummary[];
  getTreeSnapshot: ReviewTreeSnapshot;
  readDocument: ReviewDocument | null;
  readCollaboration: { global: unknown | null; document: unknown | null };
  listComments: unknown[];
  createFolder: ReviewMutationReceipt & {
    kind: 'folder';
    name: string;
    parentId: string | null;
    sortOrder: number;
    treeRevision: number;
  };
  moveNode: ReviewMutationReceipt & { treeRevision: number };
  deleteFolder: ReviewMutationReceipt & { deleted?: boolean; treeRevision: number };
  renameFolder: ReviewMutationReceipt & { name: string; treeRevision: number };
  createDocument: ReviewMutationReceipt & {
    title: string;
    content: string;
    version: number;
    treeRevision?: number;
  };
  saveInstructions: ReviewMutationReceipt;
  deleteDocument: ReviewMutationReceipt & { deleted: true };
  decide: ReviewMutationReceipt & { decision: string; document?: ReviewDocument | null };
  updateDocument: ReviewMutationReceipt & { content: string; version: number };
  createComment: ReviewCommentResult;
  deleteComment: ReviewMutationReceipt & { deleted: true };
}

export interface ReviewApi {
  readonly version: 1;
  request<K extends ReviewApiMethod>(
    method: K,
    args: ReviewApiRequestMap[K],
    options?: { signal?: AbortSignal },
  ): Promise<ReviewApiResultMap[K]>;
  subscribeChanges?(
    listener: (event: ReviewChangeEvent) => void,
    onStatus?: (state: 'idle' | 'connecting' | 'connected' | 'disconnected') => void,
  ): () => void;
}

export interface ConversationBridge {
  current?: { id: string; title?: string } | null;
  getCurrent?(): Promise<{ id: string; title?: string } | null>;
  create?(options?: Record<string, unknown>): Promise<{ id: string }>;
  open?(id: string): Promise<void> | void;
  send?(request: {
    intent: 'process-comments';
    documentId: string;
    commentIds: string[];
    conversationId?: string;
    createConversation?: boolean;
    excludeConversationId?: string;
    requestId: string;
  }): Promise<{
    requestId: string;
    status: string;
    conversationId?: string;
    createdConversation?: boolean;
  }>;
  getConversationLabel?(id: string): string | null;
  getWorkspaceLabel?(sessionId: string): string | null;
  canCreate?: boolean;
  insertReferences?(
    items: Array<{ documentId: string; label?: string }>,
  ): Promise<boolean> | boolean;
}

export interface AdapterBridge {
  capabilities: ResolvedAdapterCapabilities;
  reviewApi: ReviewApi;
  conversation?: ConversationBridge;
  workspace?: {
    list?(): Promise<Array<{ id: string; title: string }>>;
    select?(id: string): Promise<void> | void;
  };
  identity?: {
    getCurrentUser?(): Promise<{ signedIn: boolean; name?: string; avatarUrl?: string } | null>;
  };
  navigation?: {
    openDocument?(documentId: string): Promise<void> | void;
    createDocumentLink?(documentId: string): string | null;
    parseDocumentLink?(address: string): string | null;
    registerDeepLink?(listener: (url: string) => void): () => void;
  };
  files?: {
    chooseImport?(options?: {
      accept?: string[];
    }): Promise<{ name: string; type: string; bytes: Uint8Array } | null>;
    saveExport?(file: { name: string; type: string; bytes: Uint8Array }): Promise<boolean>;
  };
  clipboard?: { writeText?(text: string): Promise<void> };
  notifications?: { show?(message: { title?: string; body: string }): Promise<void> | void };
  updates?: { subscribe?(listener: () => void): () => void };
  lifecycle?: {
    subscribe?(listener: (state: 'active' | 'inactive' | 'stopping') => void): () => void;
  };
  application?: {
    openWindow?(url: string): Promise<void> | void;
    registerShortcut?(shortcut: string, listener: () => void): () => void;
  };
  runtime?: {
    manageLocalService?(
      action: 'start' | 'stop' | 'status',
    ): Promise<{ state: 'running' | 'stopped' | 'unavailable'; url?: string }>;
    chooseStorageLocation?(): Promise<string | null>;
    /**
     * Convert a profile whose stored layout predates the aggregate state.
     *
     * Hosts that cannot repair their own storage (a browser profile built on
     * IndexedDB) omit this, and the review surface then keeps its plain retry
     * affordance instead of offering an action that cannot work.
     */
    repairStorage?(): Promise<StorageRepairResult>;
  };
}

/** Outcome of a host-side storage repair, ordered from least to most work done. */
export interface StorageRepairResult {
  /** `already-open` when the service never failed, `migrated` when data changed. */
  status: 'migrated' | 'already-migrated' | 'already-open';
  /** Documents readable after the repair attempt. */
  documents: number;
  /** File name of the retained backup, or null when nothing was written. */
  backup: string | null;
}
