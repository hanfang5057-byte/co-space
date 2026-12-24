import {
  applySuggestionDecision,
  proposeSuggestion,
  proposeSuggestions,
  updateDocumentContent,
  validateDecisionBatch,
  evaluateSuggestionBatch,
  validateSuggestionBatch,
} from './suggestions.ts';
import {
  createComment,
  deleteComment,
  linkSuggestionsToComment,
  assertDocumentCanBeDeleted,
  selectSuggestions,
  prepareCommentSend,
  finishCommentSend,
  recoverInterruptedCommentSends,
} from './comments.ts';
import { applyTreeCommand, validateTreeParent } from './tree.ts';
import {
  normalizeDocumentContent,
  documentTitle,
  nextTreeOrder,
  presentReviewDocument,
  syncDocumentTitle,
} from './documents.ts';
import { updateCollaborationInstructions } from './collaboration.ts';
import { assertReviewStorage } from './storage-contract.ts';
import { requiredAt } from './required-at.ts';
import { createReviewId } from './id.ts';
import {
  MAX_IMAGE_ASSET_BYTES,
  decodeAssetBase64,
  encodeAssetBase64,
  imageAssetInfo,
  imageAssetName,
  imageAssetReference,
  sniffImageMime,
} from './assets.ts';
import type {
  CommentInput,
  CreateDocumentInput,
  CreateFolderInput,
  DecisionInput,
  ReviewDocument,
  ReviewStorage,
  ReviewTree,
  SaveInstructionsInput,
  SendInput,
  SuggestionBatchInput,
  SuggestionInput,
  TreeTransactionScope,
  TreeMutationInput,
} from './model.ts';
import type {
  ImageAssetData,
  ImageAssetInfo,
  ImageAssetStorage,
  StoredImageAsset,
} from './assets.ts';

type StorageResult<Method, Result> = Method extends (...args: never[]) => infer Output
  ? [Extract<Output, Promise<unknown>>] extends [never]
    ? Result
    : Promise<Result>
  : Result;

const payload = (operation: string, input: unknown) => ({ operation, input });
/**
 * Fingerprint payload for a tree operation.
 *
 * The base tree revision is an optimistic-concurrency precondition, not part of
 * the operation identity. A retry after a lost response re-reads the tree, so
 * keeping the revision in the fingerprint would turn an honest replay into an
 * `OPERATION_ID_CONFLICT`. The storage transaction still enforces the revision
 * for a new operation.
 */
const treePayload = (operation: string, input: object) => {
  const { baseTreeRevision: _ignored, ...rest } = input as { baseTreeRevision?: unknown };
  return payload(operation, rest);
};

/** Host- and storage-neutral review use cases. All persistence is injected. */
export class ReviewKernel<TStorage extends ReviewStorage = ReviewStorage> {
  storage: TStorage;
  createId: () => string;
  now: () => string;

  constructor(
    storage: TStorage,
    {
      createId = createReviewId,
      now = () => new Date().toISOString(),
    }: { createId?: () => string; now?: () => string } = {},
  ) {
    this.storage = assertReviewStorage(storage);
    this.createId = createId;
    this.now = now;
  }

  private imageAssetStorage(): ImageAssetStorage {
    const assets = this.storage.assets;
    if (!assets)
      throw Object.assign(new Error('Image storage is unavailable'), {
        code: 'IMAGE_STORAGE_UNAVAILABLE',
        faultDomain: 'core',
      });
    return assets;
  }

  /** Persist one immutable local image after validating its actual bytes. */
  async saveImageAsset(input: {
    docId?: string | null;
    name?: unknown;
    dataBase64: string;
  }): Promise<ImageAssetInfo> {
    const bytes = decodeAssetBase64(input.dataBase64);
    if (!bytes || bytes.length === 0)
      throw Object.assign(new Error('Image bytes are invalid'), {
        code: 'IMAGE_INVALID',
        faultDomain: 'core',
      });
    if (bytes.length > MAX_IMAGE_ASSET_BYTES)
      throw Object.assign(new Error('Image is too large'), {
        code: 'IMAGE_TOO_LARGE',
        faultDomain: 'core',
      });
    const mimeType = sniffImageMime(bytes);
    if (!mimeType)
      throw Object.assign(new Error('Unsupported image format'), {
        code: 'IMAGE_UNSUPPORTED',
        faultDomain: 'core',
      });
    const asset: StoredImageAsset = {
      id: this.createId(),
      docId: input.docId ?? null,
      name: imageAssetName(input.name, mimeType),
      mimeType,
      size: bytes.length,
      createdAt: this.now(),
      base64: encodeAssetBase64(bytes),
    };
    await this.imageAssetStorage().putAsset(asset);
    return imageAssetInfo(asset);
  }

  async readImageAsset(id: string): Promise<ImageAssetData | null> {
    const asset = await this.imageAssetStorage().getAsset(id);
    return asset ? { ...imageAssetInfo(asset), base64: asset.base64 } : null;
  }

  async listImageAssets(): Promise<StoredImageAsset[]> {
    return this.imageAssetStorage().listAssets();
  }

  async deleteImageAssets(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await this.imageAssetStorage().deleteAssets(ids);
  }

  /** Best-effort cleanup after a document leaves the tree. */
  async pruneDocumentImageAssets(docId: string): Promise<number> {
    const owned = (await this.listImageAssets()).filter((asset) => asset.docId === docId);
    if (owned.length === 0) return 0;
    const remaining = await this.listDocuments();
    const unused = owned
      .filter((asset) => {
        const reference = imageAssetReference(asset.id, asset.mimeType);
        return !remaining.some((document) => document.content.includes(reference));
      })
      .map((asset) => asset.id);
    await this.deleteImageAssets(unused);
    return unused.length;
  }

  readDocument(
    id: string,
  ): StorageResult<TStorage['readDocument'], ReviewDocument | null | undefined> {
    return this.storage.readDocument(id) as StorageResult<
      TStorage['readDocument'],
      ReviewDocument | null | undefined
    >;
  }
  listDocuments(): StorageResult<TStorage['listDocuments'], ReviewDocument[]> {
    return this.storage.listDocuments() as StorageResult<
      TStorage['listDocuments'],
      ReviewDocument[]
    >;
  }
  readTree(): StorageResult<TStorage['readTree'], ReviewTree> {
    return this.storage.readTree() as StorageResult<TStorage['readTree'], ReviewTree>;
  }
  readInstructions(
    scope: 'global' | 'document',
    docId?: string,
  ): StorageResult<TStorage['readInstructions'], unknown | null> {
    return this.storage.readInstructions(scope, docId) as StorageResult<
      TStorage['readInstructions'],
      unknown | null
    >;
  }

  private transactDocument<Result>(
    docId: string,
    revision: number | undefined,
    operationId: string | undefined,
    request: unknown,
    mutate: (document: ReviewDocument) => Result,
    outcome?: { replayed: boolean },
  ): StorageResult<TStorage['transactDocument'], Result> {
    return this.storage.transactDocument(
      docId,
      revision,
      operationId,
      request,
      mutate,
      outcome,
    ) as StorageResult<TStorage['transactDocument'], Result>;
  }
  private transactTree<Result>(
    revision: number | undefined,
    operationId: string,
    request: unknown,
    mutate: (tree: ReviewTree) => Result,
    scope?: TreeTransactionScope,
  ): StorageResult<TStorage['transactTree'], Result> {
    return this.storage.transactTree(
      revision,
      operationId,
      request,
      mutate,
      scope,
    ) as StorageResult<TStorage['transactTree'], Result>;
  }
  private transactInstructions<Result>(
    input: SaveInstructionsInput,
    request: unknown,
    mutate: (version: number) => Result,
  ): StorageResult<TStorage['transactInstructions'], Result> {
    return this.storage.transactInstructions(input, request, mutate) as StorageResult<
      TStorage['transactInstructions'],
      Result
    >;
  }

  async readReviewDocument(id: string) {
    const document = await this.storage.readDocument(id);
    if (!document) return null;
    return presentReviewDocument(document);
  }

  async listSuggestions(
    id: string,
    status: 'all' | 'pending' | 'accepted' | 'rejected' | 'conflicted' = 'all',
  ) {
    const document = await this.storage.readDocument(id);
    if (!document) return null;
    return {
      id,
      version: document.version,
      suggestions: selectSuggestions(document.suggestions, status),
    };
  }

  propose(input: SuggestionInput) {
    return this.transactDocument(
      input.docId,
      undefined,
      input.operationId,
      payload('propose', input),
      (document) =>
        proposeSuggestion(document, input, { createId: this.createId, createdAt: this.now }),
    );
  }

  proposeWithComment(input: SuggestionInput & { commentId: string }) {
    return this.transactDocument(
      input.docId,
      undefined,
      input.operationId,
      payload('proposeWithComment', input),
      (document) => {
        const result = proposeSuggestion(document, input, {
          createId: this.createId,
          createdAt: this.now,
        });
        linkSuggestionsToComment(document, {
          commentId: input.commentId,
          suggestionIds: [result.suggestion.id],
          operationId: input.operationId,
          updatedAt: this.now(),
        });
        return result;
      },
    );
  }

  proposeBatch({ docId, baseVersion, suggestions }: SuggestionBatchInput) {
    validateSuggestionBatch(suggestions);
    const operationId = requiredAt(suggestions, 0).operationId;
    return this.transactDocument(
      docId,
      undefined,
      operationId,
      payload('proposeBatch', { docId, baseVersion, suggestions }),
      (document) =>
        proposeSuggestions(
          document,
          { baseVersion, suggestions },
          { createId: this.createId, createdAt: this.now },
        ),
    );
  }

  proposeBatchWithComment(input: SuggestionBatchInput) {
    validateSuggestionBatch(input.suggestions);
    const operationId = requiredAt(input.suggestions, 0).operationId;
    return this.transactDocument(
      input.docId,
      undefined,
      operationId,
      payload('proposeBatch', input),
      (document) => {
        const result = proposeSuggestions(document, input, {
          createId: this.createId,
          createdAt: this.now,
        });
        if (input.commentId)
          linkSuggestionsToComment(document, {
            commentId: input.commentId,
            suggestionIds: result.results.map((item) => item.suggestion.id),
            operationId,
            updatedAt: this.now(),
          });
        return result;
      },
    );
  }

  decide(input: DecisionInput) {
    return this.transactDocument(
      input.docId,
      input.revision,
      input.operationId,
      payload('decide', input),
      (document) => {
        const result = applySuggestionDecision(document, input);
        syncDocumentTitle(document);
        if (result.status === 'accepted') document.updatedAt = this.now();
        return result;
      },
    );
  }

  decideBatch(decisions: DecisionInput[], expectedRevision?: number) {
    validateDecisionBatch(decisions);
    const { docId } = requiredAt(decisions, 0);
    return this.transactDocument(
      docId,
      expectedRevision,
      requiredAt(decisions, 0).operationId,
      payload('decideBatch', decisions),
      (document) => {
        for (const decision of decisions) {
          const suggestion = document.suggestions.find((item) => item.id === decision.suggestionId);
          if (!suggestion)
            throw Object.assign(new Error('Suggestion not found'), {
              code: 'SUGGESTION_NOT_FOUND',
              faultDomain: 'core',
            });
          if (suggestion.status !== 'pending')
            throw Object.assign(new Error('Suggestion changed; review the latest document'), {
              code: 'DECISION_CONFLICT',
              faultDomain: 'core',
            });
        }
        const outcome = evaluateSuggestionBatch(document, decisions);
        Object.assign(document, outcome.document);
        syncDocumentTitle(document);
        return outcome.results;
      },
    );
  }

  updateContent(input: {
    docId: string;
    baseVersion: number;
    content: string;
    operationId: string;
  }) {
    return this.transactDocument(
      input.docId,
      undefined,
      input.operationId,
      payload('updateContent', input),
      (document) => {
        const result = updateDocumentContent(document, input);
        // Historical rows may carry a stale title; a same-content rename still
        // refreshes the single derived source of truth.
        syncDocumentTitle(document);
        if (!result.unchanged) document.updatedAt = this.now();
        return result;
      },
    );
  }

  createComment(
    input: Omit<CommentInput, 'quote' | 'body' | 'anchor'> & {
      quote: unknown;
      body: unknown;
      anchor: { from: unknown; to: unknown; version?: unknown };
    },
  ) {
    return this.transactDocument(
      input.docId,
      input.revision,
      input.operationId,
      payload('createComment', input),
      (document) =>
        createComment(document, input, { createId: this.createId, createdAt: this.now }).comment,
    );
  }

  deleteComment(input: {
    docId: string;
    commentId: string;
    revision?: number;
    operationId: string;
  }) {
    return this.transactDocument(
      input.docId,
      input.revision,
      input.operationId,
      payload('deleteComment', input),
      (document) => deleteComment(document, input.commentId),
    );
  }

  async findSend(operationId: string) {
    for (const document of await this.storage.listDocuments()) {
      const comment = document.comments.find((item) => item.send?.operationId === operationId);
      if (comment)
        return {
          sessionId: comment.send?.sessionId,
          status: comment.send?.status ?? comment.status,
          docId: document.id,
        };
    }
    return undefined;
  }

  async prepareSend(input: SendInput) {
    const prior = await this.findSend(input.operationId);
    // Whether this call created the send or replayed one is decided inside the
    // transaction. Deriving it from a read before the commit let two concurrent
    // callers both believe they were first and both prompt the host.
    const outcome = { replayed: false };
    const result = await this.storage.transactDocument(
      input.docId,
      undefined,
      input.operationId,
      payload('prepareSend', input),
      (document) => prepareCommentSend(document, input),
      outcome,
    );
    return { ...result, status: prior?.status ?? result.status, replay: outcome.replayed };
  }

  async finishSend(input: {
    operationId: string;
    status: 'sent' | 'failed' | 'unknown';
    error?: string | null;
  }) {
    const send = await this.findSend(input.operationId);
    if (!send)
      throw Object.assign(new Error('Send not found'), {
        code: 'SEND_NOT_FOUND',
        faultDomain: 'core',
      });
    return this.storage.transactDocument(
      send.docId,
      undefined,
      undefined,
      payload('finishSend', input),
      (document) => finishCommentSend(document, input),
    );
  }

  async recoverInterruptedSends() {
    const documents = await this.storage.listDocuments();
    const recovered = [];
    for (const document of documents) {
      if (!document.comments.some((comment) => comment.send?.status === 'sending')) continue;
      const result = await this.storage.transactDocument(
        document.id,
        undefined,
        undefined,
        payload('recoverInterruptedSends', { docId: document.id }),
        (current) => recoverInterruptedCommentSends(current),
      );
      if (result) recovered.push(document.id);
    }
    return recovered;
  }

  createDocument(input: CreateDocumentInput) {
    const content = normalizeDocumentContent(input);
    return this.transactTree(
      input.baseTreeRevision,
      input.operationId,
      treePayload('createDocument', { ...input, content }),
      (tree) => {
        const parentId = validateTreeParent(tree.nodes, input.parentId);
        const id = this.createId();
        const createdAt = this.now();
        const document = {
          id,
          title: documentTitle(content),
          content,
          version: 0,
          comments: [],
          suggestions: [],
          parentId,
          sortOrder: nextTreeOrder(tree.nodes, parentId),
          createdAt,
          updatedAt: createdAt,
        };
        tree.documents.push(document);
        tree.nodes.push({
          id: `document:${id}`,
          kind: 'document',
          documentId: id,
          parentId,
          sortOrder: document.sortOrder,
          createdAt: document.createdAt,
          updatedAt: document.updatedAt,
        });
        return { id, title: documentTitle(content), version: 0, content };
      },
      // The new document is appended by the mutator; existing bodies are not read.
      {},
    );
  }

  createFolder(input: CreateFolderInput) {
    return this.transactTree(
      input.baseTreeRevision,
      input.operationId,
      treePayload('createFolder', input),
      (tree) => {
        const { nodes, result } = applyTreeCommand(
          tree,
          { type: 'createFolder', parentId: input.parentId, name: input.name },
          { createId: this.createId, now: this.now },
        );
        tree.nodes = nodes;
        return result;
      },
      {},
    );
  }

  mutateTree(input: TreeMutationInput) {
    const { type, nodeId, parentId, beforeNodeId, name } = input;
    return this.transactTree(
      input.baseTreeRevision,
      input.operationId,
      treePayload(type, input),
      (tree) => {
        const { nodes, result } = applyTreeCommand(
          tree,
          { type, nodeId, parentId, beforeNodeId, name },
          { createId: this.createId, now: this.now },
        );
        tree.nodes = nodes;
        if (type === 'moveNode') {
          for (const node of nodes.filter((item) => item.kind === 'document')) {
            const document = tree.documents.find((item) => item.id === node.documentId);
            if (document) {
              document.parentId = node.parentId;
              document.sortOrder = node.sortOrder;
            }
          }
        }
        return result;
      },
      mutationScope(input),
    );
  }

  async deleteDocument({
    docId,
    baseTreeRevision,
    operationId,
  }: {
    docId: string;
    baseTreeRevision: number;
    operationId: string;
  }) {
    return this.transactTree(
      baseTreeRevision,
      operationId,
      payload('deleteDocument', { docId }),
      (tree) => {
        const document = tree.documents.find((item) => item.id === docId);
        assertDocumentCanBeDeleted(document ?? null);
        tree.documents = tree.documents.filter((item) => item.id !== docId);
        tree.nodes = tree.nodes.filter((item) => item.id !== `document:${docId}`);
        if (tree.instructions) delete tree.instructions[`doc:${docId}`];
        return { id: docId, deleted: true };
      },
      { documentIds: [docId] },
    );
  }

  saveInstructions(input: SaveInstructionsInput) {
    return this.transactInstructions(input, payload('saveInstructions', input), (currentVersion) =>
      updateCollaborationInstructions({ ...input, currentVersion, updatedAt: this.now }),
    );
  }
}

/**
 * Documents a move may touch: the moved document and the destination siblings
 * whose order is renumbered. A folder move changes no document placement, so it
 * reads no document bodies.
 */
function mutationScope(input: TreeMutationInput): TreeTransactionScope {
  if (input.type !== 'moveNode') return {};
  const documentId = input.nodeId.startsWith('document:')
    ? input.nodeId.slice('document:'.length)
    : null;
  // A folder move renumbers folder placements only. A document move also
  // renumbers its destination siblings, whose bodies the kernel updates.
  if (!documentId) return {};
  return { documentIds: [documentId], parents: [input.parentId ?? null] };
}
