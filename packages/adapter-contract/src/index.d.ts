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
  | 'listSpaces' | 'listDocuments' | 'getTreeSnapshot' | 'getDocumentSummaries'
  | 'createFolder' | 'moveNode' | 'deleteFolder' | 'renameFolder' | 'createDocument'
  | 'readDocument' | 'readCollaboration' | 'saveInstructions' | 'deleteDocument'
  | 'decide' | 'updateDocument' | 'listComments' | 'createComment' | 'deleteComment';

export type ReviewChangeEvent =
  | { type: 'ready' | 'reset'; cursor?: number; runtimeId?: string }
  | { type: 'changed'; documentId: string; revision?: number; cursor?: number; kinds?: string[]; deleted?: boolean; runtimeId?: string }
  | { type: 'tree.changed'; treeRevision: number; cursor?: number; runtimeId?: string };

export interface ReviewApiRequestMap {
  listSpaces: Record<string, never>; listDocuments: Record<string, never>; getTreeSnapshot: Record<string, never>; getDocumentSummaries: Record<string, never>;
  createFolder: { parentId?: string | null; name: string; baseTreeRevision: number; operationId: string };
  moveNode: { nodeId: string; parentId: string | null; beforeNodeId?: string | null; baseTreeRevision: number; operationId: string };
  deleteFolder: { nodeId: string; baseTreeRevision: number; operationId: string };
  renameFolder: { nodeId: string; name: string; baseTreeRevision: number; operationId: string };
  createDocument: { title?: string; content?: string; parentId?: string | null; baseTreeRevision?: number; operationId: string };
  readDocument: { docId: string }; readCollaboration: { docId?: string };
  saveInstructions: { scope: 'global' | 'document'; docId?: string; content: string; baseVersion: number; operationId: string };
  deleteDocument: { docId: string; baseTreeRevision?: number; operationId: string };
  decide: { docId: string; suggestionId: string; decision: 'accept' | 'reject'; revision?: number; operationId: string };
  updateDocument: { docId: string; baseVersion: number; content: string; operationId: string };
  listComments: { docId: string };
  createComment: { docId: string; quote: string; body: string; anchor: { from: number; to: number; version: number }; revision?: number; operationId: string };
  deleteComment: { docId: string; commentId: string; revision?: number; operationId: string };
}

export interface ReviewDocumentSummary { id: string; title: string; version: number; revision?: number; pending?: number }
export interface ReviewDocument { id: string; title?: string; content: string; version: number; revision?: number; suggestions: unknown[]; comments: unknown[] }
export interface ReviewTreeSnapshot { documents: ReviewDocumentSummary[]; nodes: Array<Record<string, unknown>>; treeRevision: number }
export interface ReviewApiResultMap {
  listSpaces: Array<{ id: string; name: string }>;
  listDocuments: ReviewDocumentSummary[]; getDocumentSummaries: ReviewDocumentSummary[];
  getTreeSnapshot: ReviewTreeSnapshot;
  readDocument: ReviewDocument | null;
  readCollaboration: { global: unknown | null; document: unknown | null };
  listComments: unknown[];
  createFolder: Record<string, unknown>; moveNode: Record<string, unknown>; deleteFolder: Record<string, unknown>; renameFolder: Record<string, unknown>;
  createDocument: Record<string, unknown>; saveInstructions: Record<string, unknown>; deleteDocument: Record<string, unknown>;
  decide: Record<string, unknown>; updateDocument: Record<string, unknown>; createComment: Record<string, unknown>; deleteComment: Record<string, unknown>;
}

export interface ReviewApi {
  readonly version: 1;
  request<K extends ReviewApiMethod>(method: K, args: ReviewApiRequestMap[K], options?: { signal?: AbortSignal }): Promise<ReviewApiResultMap[K]>;
  subscribeChanges?(listener: (event: ReviewChangeEvent) => void, onStatus?: (state: 'idle' | 'connecting' | 'connected' | 'disconnected') => void): () => void;
}

export const REVIEW_API_VERSION: 1;
export const REVIEW_API_METHODS: readonly ReviewApiMethod[];
export const REVIEW_HOST_EXTENSION_METHODS: readonly ('getUser' | 'sendComments')[];
export const REVIEW_CHANGE_EVENT_TYPES: readonly ReviewChangeEvent['type'][];
export function isReviewApiMethod(method: unknown): method is ReviewApiMethod;
export function isReviewHostExtensionMethod(method: unknown): method is 'getUser' | 'sendComments';
export function assertReviewApiMethod(method: unknown): ReviewApiMethod;
export function assertReviewHostMethod(method: unknown): ReviewApiMethod | 'getUser' | 'sendComments';
export function validateReviewApiArgs(method: unknown, args: unknown): Record<string, unknown>;
export function validateReviewApiResult<T = unknown>(method: unknown, result: T): T;
export function validateReviewChangeEvent(event: unknown): ReviewChangeEvent | null;
export function createReviewApi(bridge: {
  request<T = unknown>(method: ReviewApiMethod, args?: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<T>;
  subscribeChanges?(listener: (event: ReviewChangeEvent) => void, onStatus?: (state: 'idle' | 'connecting' | 'connected' | 'disconnected') => void): () => void;
}): ReviewApi;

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
  }): Promise<{ requestId: string; status: string; conversationId?: string; createdConversation?: boolean }>;
  getConversationLabel?(id: string): string | null;
  getWorkspaceLabel?(sessionId: string): string | null;
  canCreate?: boolean;
  insertReferences?(items: Array<{ documentId: string; label?: string }>): Promise<boolean> | boolean;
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
    chooseImport?(options?: { accept?: string[] }): Promise<{ name: string; type: string; bytes: Uint8Array } | null>;
    saveExport?(file: { name: string; type: string; bytes: Uint8Array }): Promise<boolean>;
  };
  clipboard?: { writeText?(text: string): Promise<void> };
  notifications?: { show?(message: { title?: string; body: string }): Promise<void> | void };
  updates?: { subscribe?(listener: () => void): () => void };
  lifecycle?: { subscribe?(listener: (state: 'active' | 'inactive' | 'stopping') => void): () => void };
  application?: {
    openWindow?(url: string): Promise<void> | void;
    registerShortcut?(shortcut: string, listener: () => void): () => void;
  };
  runtime?: {
    manageLocalService?(action: 'start' | 'stop' | 'status'): Promise<{ state: 'running' | 'stopped' | 'unavailable'; url?: string }>;
    chooseStorageLocation?(): Promise<string | null>;
  };
}

export const ADAPTER_CONTRACT_VERSION: 2;
export const HOST_CAPABILITIES: readonly HostCapability[];
export function resolveAdapterCapabilities(
  declaration: AdapterDeclaration,
  availableNow?: HostCapability[],
): ResolvedAdapterCapabilities;
export function supportsCapability(
  resolved: Pick<ResolvedAdapterCapabilities, 'available'> | null | undefined,
  capability: HostCapability,
): boolean;
