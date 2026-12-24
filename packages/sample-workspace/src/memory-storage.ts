import {
  assertWritableReviewDocument,
  assertWritableReviewTree,
  type ReviewDocument,
  type ReviewStorage,
  type ReviewTree,
  type SaveInstructionsInput,
} from '@cospace/review-core';

interface StoredOperation {
  fingerprint: string;
  result: unknown;
}

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};

const clone = <T>(value: T): T => structuredClone(value);

/**
 * A deliberately process-local ReviewStorage for the disposable sample.
 *
 * It follows the same revision, replay and write-validation rules as the
 * durable stores, but nothing is written outside this object. The sample is
 * expected to disappear with the page, so there is no recovery or migration
 * surface here.
 */
export class SampleReviewStorage implements ReviewStorage {
  private documents: ReviewDocument[] = [];
  private nodes: ReviewTree['nodes'] = [];
  private treeRevision = 0;
  private readonly operations = new Map<string, StoredOperation>();
  private readonly operationsByDocument = new Map<string, Set<string>>();
  private readonly expiredOperations = new Set<string>();
  private readonly instructions = new Map<string, unknown>();

  readDocument(id: string): ReviewDocument | null {
    const document = this.documents.find((item) => item.id === id);
    return document ? clone(document) : null;
  }

  listDocuments(): ReviewDocument[] {
    return clone(this.documents);
  }

  readTree(): ReviewTree {
    return {
      documents: clone(this.documents),
      nodes: clone(this.nodes),
      treeRevision: this.treeRevision,
    };
  }

  readInstructions(scope: 'global' | 'document', docId?: string): unknown | null {
    const value = this.instructions.get(scope === 'global' ? 'global' : `doc:${docId ?? ''}`);
    return value === undefined ? null : clone(value);
  }

  private replay<T>(
    operationId: string | undefined,
    request: unknown,
    outcome?: { replayed: boolean },
  ): { found: boolean; result?: T } {
    if (!operationId) return { found: false };
    if (this.expiredOperations.has(operationId))
      fail('OPERATION_EXPIRED', 'This operation no longer applies to a live document');
    const prior = this.operations.get(operationId);
    if (!prior) return { found: false };
    if (prior.fingerprint !== JSON.stringify(request))
      fail('OPERATION_ID_CONFLICT', 'This operation ID was already used for another change');
    if (outcome) outcome.replayed = true;
    return { found: true, result: clone(prior.result) as T };
  }

  private remember(
    operationId: string | undefined,
    request: unknown,
    result: unknown,
    documentId?: string,
  ): void {
    if (!operationId) return;
    this.operations.set(operationId, {
      fingerprint: JSON.stringify(request),
      result: clone(result),
    });
    if (!documentId) return;
    let ids = this.operationsByDocument.get(documentId);
    if (!ids) {
      ids = new Set();
      this.operationsByDocument.set(documentId, ids);
    }
    ids.add(operationId);
  }

  private expireDocument(documentId: string): void {
    const ids = this.operationsByDocument.get(documentId);
    if (!ids) return;
    for (const id of ids) {
      this.operations.delete(id);
      this.expiredOperations.add(id);
    }
    this.operationsByDocument.delete(documentId);
  }

  transactDocument<T>(
    id: string,
    expectedRevision: number | undefined,
    operationId: string | undefined,
    request: unknown,
    mutate: (document: ReviewDocument) => T,
    outcome?: { replayed: boolean },
  ): T {
    const replay = this.replay<T>(operationId, request, outcome);
    if (replay.found) return replay.result as T;

    const index = this.documents.findIndex((item) => item.id === id);
    if (index < 0) return fail('DOCUMENT_NOT_FOUND', 'Document not found');
    const document = clone(this.documents[index]!);
    if (
      expectedRevision !== undefined &&
      expectedRevision !== null &&
      document.revision !== expectedRevision
    )
      fail('VERSION_CONFLICT', 'Document changed');

    const raw = mutate(document);
    if (document.id !== id) fail('INVALID_INPUT', 'Document ID cannot be changed');
    document.revision = (document.revision ?? document.version ?? 0) + 1;
    assertWritableReviewDocument(document);
    this.documents[index] = document;

    const result =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? { ...raw, revision: document.revision }
        : raw;
    this.remember(operationId, request, result, id);
    return result as T;
  }

  transactTree<T>(
    expectedRevision: number | undefined,
    operationId: string,
    request: unknown,
    mutate: (tree: ReviewTree) => T,
  ): T {
    const replay = this.replay<T>(operationId, request);
    if (replay.found) return replay.result as T;
    if (expectedRevision !== undefined && expectedRevision !== this.treeRevision)
      fail('TREE_CONFLICT', 'Document tree changed');

    const tree = this.readTree();
    const previousDocuments = new Map(tree.documents.map((item) => [item.id, item]));
    const raw = mutate(tree);
    const placements = new Map(
      tree.nodes.flatMap((node) =>
        node.kind === 'document' ? [[node.documentId, node] as const] : [],
      ),
    );
    for (const document of tree.documents) {
      const node = placements.get(document.id);
      if (node) {
        document.parentId = node.parentId;
        document.sortOrder = node.sortOrder;
      }
    }
    tree.treeRevision += 1;
    assertWritableReviewTree(tree);

    const live = new Set(tree.documents.map((item) => item.id));
    for (const id of previousDocuments.keys()) {
      if (!live.has(id)) this.instructions.delete(`doc:${id}`);
    }
    const removed = [...previousDocuments.keys()].filter((id) => !live.has(id));
    for (const id of removed) {
      this.expireDocument(id);
    }
    this.documents = tree.documents;
    this.nodes = tree.nodes;
    this.treeRevision = tree.treeRevision;

    const result =
      raw && typeof raw === 'object' && !Array.isArray(raw)
        ? { ...raw, treeRevision: tree.treeRevision }
        : raw;
    const createdId =
      raw &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      'id' in raw &&
      typeof raw.id === 'string' &&
      !previousDocuments.has(raw.id) &&
      live.has(raw.id)
        ? raw.id
        : undefined;
    this.remember(operationId, request, result, createdId);
    return result as T;
  }

  transactInstructions<T>(
    input: SaveInstructionsInput,
    request: unknown,
    mutate: (currentVersion: number) => T,
  ): T {
    const replay = this.replay<T>(input.operationId, request);
    if (replay.found) return replay.result as T;
    if (
      input.scope === 'document' &&
      !this.documents.some((document) => document.id === input.docId)
    )
      fail('DOCUMENT_NOT_FOUND', 'Document not found');
    const key = input.scope === 'global' ? 'global' : `doc:${input.docId ?? ''}`;
    const current = this.instructions.get(key);
    const currentVersion =
      current &&
      typeof current === 'object' &&
      'version' in current &&
      typeof current.version === 'number'
        ? current.version
        : 0;
    const result = mutate(currentVersion);
    this.instructions.set(key, clone(result));
    this.remember(
      input.operationId,
      request,
      result,
      input.scope === 'document' ? input.docId : undefined,
    );
    return result;
  }
}
