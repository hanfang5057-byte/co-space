/** Version of the adapter-to-CoSpace integration contract. */
import type { ReviewApi } from './review-api.ts';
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
  parseReviewApiRequest,
  parseReviewApiResult,
  parseReviewChangeEvent,
  createReviewApi,
} from './review-api.ts';
export type {
  ReviewApi,
  ReviewApiMethod,
  ReviewApiRequestMap,
  ReviewApiResultMap,
  ReviewChangeEvent,
  ReviewChangeEventType,
  ReviewCommentResult,
  ReviewComment,
  ReviewDocument,
  ReviewSuggestion,
  ReviewDocumentSummary,
  ReviewInstructions,
  ReviewImageAsset,
  ReviewTreeSnapshot,
} from './review-api.ts';
export {
  createStoredImageAsset,
  decodeAssetBase64,
  decodeStoredImageAsset,
  encodeAssetBase64,
  imageAssetInfo,
  imageAssetName,
  imageAssetReference,
  parseImageAssetReference,
  sniffImageMime,
  MAX_IMAGE_ASSET_BYTES,
  IMAGE_ASSET_MIME_TYPES,
} from './image-asset.ts';
export type {
  ImageAssetData,
  ImageAssetInfo,
  ImageAssetMimeType,
  ImageAssetStorage,
  StoredImageAsset,
} from './image-asset.ts';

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
  };
}
