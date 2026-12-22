import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applySuggestionDecision,
  proposeSuggestion,
  proposeSuggestions,
  validateSuggestionBatch,
  validateDecisionBatch,
  evaluateSuggestionBatch,
  updateDocumentContent,
  canEditDocument,
  validateCommentSelection,
  resolveCommentAnchor,
  linkSuggestionsToComment,
  deleteComment,
  createComment,
  assertDocumentCanBeDeleted,
  selectSuggestions,
  applyTreeCommand,
  normalizeDocumentContent,
  documentTitle,
  nextTreeOrder,
  documentSummary,
  selectReviewSuggestions,
  presentReviewDocument,
  updateCollaborationInstructions,
  ReviewKernel,
  REVIEW_STORAGE_CONTRACT,
  assertReviewStorage,
} from '../index.ts';
import type {
  CommentDocumentState,
  DecisionInput,
  ReviewDocument,
  ReviewStorage,
  ReviewTree,
  ReviewTreeNode,
  SaveInstructionsInput,
  Suggestion,
  SuggestionDocumentState,
} from '../src/model.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const error = (code: string) => (value: unknown) =>
  (value as { code?: unknown } | null)?.code === code;
const suggestion = (
  id: string,
  from: number,
  to: number,
  expected: string,
  replacement: string,
  order: number,
): Suggestion => ({
  id,
  status: 'pending',
  baseVersion: 0,
  from,
  to,
  expected,
  replacement,
  order,
});

class MemoryReviewStorage implements ReviewStorage {
  documents: ReviewDocument[] = [];
  nodes: ReviewTree['nodes'] = [];
  treeRevision = 0;
  operations = new Map<string, { fingerprint: string; result: unknown }>();
  instructions = new Map<string, unknown>();
  readDocument(id: string): ReviewDocument | null {
    const value = this.documents.find((item) => item.id === id);
    return value ? structuredClone(value) : null;
  }
  listDocuments(): ReviewDocument[] {
    return structuredClone(this.documents);
  }
  readTree(): ReviewTree {
    return {
      documents: structuredClone(this.documents),
      nodes: structuredClone(this.nodes),
      treeRevision: this.treeRevision,
    };
  }
  readInstructions(scope: 'global' | 'document', docId?: string): unknown | null {
    const value = this.instructions.get(`${scope}:${docId || ''}`);
    return value ? structuredClone(value) : null;
  }
  transactDocument<T>(
    id: string,
    version: number | undefined,
    operationId: string | undefined,
    request: unknown,
    mutate: (document: ReviewDocument) => T,
    outcome?: { replayed: boolean },
  ): T {
    const fingerprint = JSON.stringify(request);
    if (operationId && this.operations.has(operationId)) {
      const prior = this.operations.get(operationId)!;
      if (prior.fingerprint !== fingerprint)
        throw Object.assign(new Error(), { code: 'OPERATION_ID_CONFLICT' });
      if (outcome) outcome.replayed = true;
      return structuredClone(prior.result) as T;
    }
    const index = this.documents.findIndex((item) => item.id === id);
    if (index < 0) throw Object.assign(new Error(), { code: 'DOCUMENT_NOT_FOUND' });
    const document = structuredClone(this.documents[index]!);
    if (version !== undefined && version !== null && document.version !== version)
      throw Object.assign(new Error(), { code: 'VERSION_CONFLICT' });
    const result = mutate(document);
    this.documents[index] = document;
    if (operationId)
      this.operations.set(operationId, { fingerprint, result: structuredClone(result) });
    return result;
  }
  transactTree<T>(
    version: number,
    operationId: string,
    request: unknown,
    mutate: (tree: ReviewTree) => T,
  ): T {
    const fingerprint = JSON.stringify(request);
    if (operationId && this.operations.has(operationId)) {
      const prior = this.operations.get(operationId)!;
      if (prior.fingerprint !== fingerprint)
        throw Object.assign(new Error(), { code: 'OPERATION_ID_CONFLICT' });
      return structuredClone(prior.result) as T;
    }
    if (version !== undefined && version !== this.treeRevision)
      throw Object.assign(new Error(), { code: 'TREE_CONFLICT' });
    const tree = this.readTree();
    const result = mutate(tree);
    this.documents = tree.documents;
    this.nodes = tree.nodes;
    this.treeRevision++;
    if (operationId)
      this.operations.set(operationId, { fingerprint, result: structuredClone(result) });
    return result;
  }
  transactInstructions<T>(
    input: SaveInstructionsInput,
    _request: unknown,
    mutate: (currentVersion: number) => T,
  ): T {
    const key = `${input.scope}:${input.docId || ''}`;
    const prior = this.instructions.get(key) as { version?: number } | undefined;
    const result = mutate(prior?.version || 0);
    this.instructions.set(key, result);
    return result;
  }
}

test('kernel source has no host or storage dependencies', async () => {
  async function files(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true });
    return (
      await Promise.all(
        entries.map((entry) =>
          entry.isDirectory() ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)],
        ),
      )
    ).flat();
  }
  for (const file of [...(await files(path.join(root, 'src'))), path.join(root, 'index.ts')]) {
    const source = await readFile(file, 'utf8');
    assert.doesNotMatch(
      source,
      /from\s+['"](?:node:|.*storage-sqlite|.*storage-indexeddb|chrome|dsh)/i,
      path.relative(root, file),
    );
    assert.doesNotMatch(source, /DatabaseSync|indexedDB|chrome\./, path.relative(root, file));
  }
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  // Runtime dependencies stay pure: compact IDs and the shared plain-text title
  // contract. Storage, host, transport and UI packages must stay out.
  assert.deepEqual(
    Object.keys(manifest.dependencies ?? {}).sort(),
    ['@cospace/document-title', '@cospace/id'],
    'kernel runtime may only depend on pure shared packages',
  );
});

test('kernel facade owns use cases and talks to the defined storage port', () => {
  assert.deepEqual(REVIEW_STORAGE_CONTRACT.methods, [
    'readDocument',
    'listDocuments',
    'readTree',
    'readInstructions',
    'transactDocument',
    'transactTree',
    'transactInstructions',
  ]);
  assert.throws(
    () => assertReviewStorage({ transaction() {} } as unknown as ReviewStorage),
    TypeError,
  );
  let seq = 0;
  const storage = new MemoryReviewStorage();
  const kernel = new ReviewKernel<MemoryReviewStorage>(storage, {
    createId: () => `id-${++seq}`,
    now: () => `time-${seq}`,
  });
  const created = kernel.createDocument({
    title: 'First',
    baseTreeRevision: 0,
    operationId: 'create-1',
  });
  const proposed = kernel.propose({
    docId: created.id,
    baseVersion: 0,
    from: 2,
    to: 7,
    expected: 'First',
    replacement: 'Second',
    operationId: 'propose-1',
  });
  assert.equal(proposed.suggestion.replacement, 'Second');
  const accepted = kernel.decide({
    docId: created.id,
    suggestionId: proposed.suggestion.id,
    decision: 'accept',
    revision: 0,
    operationId: 'decide-1',
  });
  assert.equal(accepted.status, 'accepted');
  assert.match(kernel.readDocument(created.id)!.content, /Second/);
  assert.deepEqual(
    kernel.propose({
      docId: created.id,
      baseVersion: 0,
      from: 2,
      to: 7,
      expected: 'First',
      replacement: 'Second',
      operationId: 'propose-1',
    }),
    proposed,
  );
});

test('kernel owns generated document metadata, tree transitions, and instruction timestamps', () => {
  let seq = 0;
  const storage = new MemoryReviewStorage();
  const kernel = new ReviewKernel(storage, {
    createId: () => `core-${++seq}`,
    now: () => `time-${seq}`,
  });
  const folder = kernel.createFolder({
    name: 'Research',
    baseTreeRevision: 0,
    operationId: 'folder-op',
  });
  const created = kernel.createDocument({
    title: 'Notes',
    parentId: folder.id,
    baseTreeRevision: 1,
    operationId: 'doc-op',
  });
  const tree = kernel.readTree();
  assert.equal(tree.documents[0]!.id, created.id);
  assert.equal(tree.documents[0]!.createdAt, tree.documents[0]!.updatedAt);
  assert.equal(
    tree.nodes.find(
      (node): node is Extract<ReviewTreeNode, { kind: 'document' }> =>
        node.kind === 'document' && node.documentId === created.id,
    )?.parentId,
    folder.id,
  );
  const saved = kernel.saveInstructions({
    scope: 'global',
    content: '  Be concise  ',
    baseVersion: 0,
    operationId: 'instructions-op',
  });
  assert.deepEqual(saved, {
    scope: 'global',
    content: 'Be concise',
    version: 1,
    updatedAt: 'time-2',
  });
});

test('kernel applies decisions atomically and storage retries replay the original result', () => {
  let seq = 0;
  const storage = new MemoryReviewStorage();
  const kernel = new ReviewKernel(storage, {
    createId: () => `core-${++seq}`,
    now: () => `time-${seq}`,
  });
  const created = kernel.createDocument({
    content: 'alpha beta',
    baseTreeRevision: 0,
    operationId: 'doc-create',
  });
  const batch = kernel.proposeBatch({
    docId: created.id,
    baseVersion: 0,
    suggestions: [
      { operationId: 'proposal-a', from: 0, to: 5, expected: 'alpha', replacement: 'A' },
      { operationId: 'proposal-b', from: 6, to: 10, expected: 'beta', replacement: 'B' },
    ],
  });
  const decisions: DecisionInput[] = batch.results.map(({ suggestion }) => ({
    docId: created.id,
    suggestionId: suggestion.id,
    operationId: `decision-${suggestion.id}`,
    decision: 'accept',
  }));
  const before = kernel.readDocument(created.id);
  assert.throws(
    () =>
      kernel.decideBatch([
        { ...decisions[0]!, decision: 'reject' },
        { ...decisions[1]!, suggestionId: 'missing' },
      ]),
    error('SUGGESTION_NOT_FOUND'),
  );
  assert.equal(kernel.readDocument(created.id)!.content, before!.content);
  assert.deepEqual(
    kernel.readDocument(created.id)!.suggestions.map((item) => item.status),
    ['pending', 'pending'],
  );
  assert.deepEqual(kernel.decideBatch(decisions), kernel.decideBatch(decisions));
  assert.equal(kernel.readDocument(created.id)!.content, 'A B');
  assert.throws(
    () => kernel.decideBatch(decisions.map((item) => ({ ...item, decision: 'reject' }))),
    error('OPERATION_ID_CONFLICT'),
  );
});

test('kernel rejects malformed comments before mutation and prevents deleting an in-flight comment document', async () => {
  let seq = 0;
  const storage = new MemoryReviewStorage();
  const kernel = new ReviewKernel(storage, { createId: () => `core-${++seq}` });
  const created = kernel.createDocument({
    content: 'hello world',
    baseTreeRevision: 0,
    operationId: 'comment-doc',
  });
  assert.throws(
    () =>
      kernel.createComment({
        docId: created.id,
        quote: 'world',
        body: null,
        anchor: { from: 6, to: 11, version: 0 },
        operationId: 'bad-comment',
      }),
    error('INVALID_INPUT'),
  );
  assert.equal(kernel.readDocument(created.id)!.comments.length, 0);
  kernel.storage.documents[0]!.comments.push({
    id: 'sending',
    docId: created.id,
    quote: 'world',
    body: 'note',
    status: 'sending',
    anchor: { from: 6, to: 11, version: 0 },
    contextBefore: 'hello ',
    contextAfter: '',
    processing: {
      status: 'pending',
      suggestionIds: [],
      reason: null,
      operationId: null,
      updatedAt: null,
    },
    createdAt: null,
  });
  await assert.rejects(
    async () =>
      kernel.deleteDocument({ docId: created.id, baseTreeRevision: 1, operationId: 'delete-busy' }),
    error('COMMENT_BUSY'),
  );
  assert.ok(kernel.readDocument(created.id));
});

test('kernel owns explicit comment-send transitions, retries, and interrupted recovery', async () => {
  let seq = 0;
  const storage = new MemoryReviewStorage();
  const kernel = new ReviewKernel(storage, {
    createId: () => `core-${++seq}`,
    now: () => `time-${seq}`,
  });
  const created = kernel.createDocument({
    content: 'hello world',
    baseTreeRevision: 0,
    operationId: 'send-doc',
  });
  const comment = kernel.createComment({
    docId: created.id,
    quote: 'world',
    body: 'Please revise',
    anchor: { from: 6, to: 11, version: 0 },
    operationId: 'send-comment',
  });
  const input = {
    docId: created.id,
    commentIds: [comment.id],
    sessionId: 'session-1',
    operationId: 'send-op',
  };
  const prepared = await kernel.prepareSend(input);
  assert.equal(prepared.status, 'sending');
  assert.equal(prepared.comments[0]!.body, 'Please revise');
  assert.equal((await kernel.findSend('send-op'))?.sessionId, 'session-1');
  const retried = await kernel.prepareSend(input);
  assert.equal(retried.status, prepared.status);
  assert.equal(retried.sessionId, prepared.sessionId);
  assert.equal(retried.replay, true);
  assert.equal((await kernel.readDocument(created.id))?.comments[0]?.status, 'sending');
  assert.deepEqual(await kernel.finishSend({ operationId: 'send-op', status: 'sent' }), {
    requestId: 'send-op',
    status: 'sent',
  });
  assert.deepEqual(await kernel.finishSend({ operationId: 'send-op', status: 'sent' }), {
    requestId: 'send-op',
    status: 'sent',
  });
  assert.equal((await kernel.readDocument(created.id))?.comments[0]?.status, 'sent');

  const second = kernel.createComment({
    docId: created.id,
    quote: 'hello',
    body: 'Another request',
    anchor: { from: 0, to: 5, version: 0 },
    operationId: 'send-comment-2',
  });
  await kernel.prepareSend({
    docId: created.id,
    commentIds: [second.id],
    sessionId: 'session-2',
    operationId: 'send-op-2',
  });
  assert.deepEqual(await kernel.recoverInterruptedSends(), [created.id]);
  assert.equal(
    (await kernel.readDocument(created.id))?.comments.find((item) => item.id === second.id)?.status,
    'unknown',
  );
});

test('suggestion proposal validates version, ranges, anchors, UTF-16 boundaries and overlap', () => {
  const doc = { id: 'd', version: 0, content: 'alpha beta', suggestions: [] };
  const first = proposeSuggestion(doc, {
    baseVersion: 0,
    from: 0,
    to: 5,
    expected: 'alpha',
    replacement: 'A',
    author: 'CODEx',
    explanation: ' edit ',
  });
  assert.equal(first.suggestion.author, 'codex');
  assert.equal(first.suggestion.explanation, 'edit');
  assert.equal(first.suggestion.before, '');
  assert.equal(first.suggestion.after, ' beta');
  assert.throws(
    () =>
      proposeSuggestion(doc, {
        baseVersion: 1,
        from: 6,
        to: 10,
        expected: 'beta',
        replacement: 'B',
      }),
    error('VERSION_CONFLICT'),
  );
  assert.throws(
    () =>
      proposeSuggestion(doc, { baseVersion: 0, from: 1, to: 1, expected: '', replacement: 'x' }),
    error('OVERLAPPING_SUGGESTION'),
  );
  assert.throws(
    () =>
      proposeSuggestion(doc, { baseVersion: 0, from: 1, to: 2, expected: 'x', replacement: 'y' }),
    error('ANCHOR_STALE'),
  );
  const emoji = { id: 'e', version: 0, content: 'a😀b', suggestions: [] };
  assert.throws(
    () =>
      proposeSuggestion(emoji, { baseVersion: 0, from: 2, to: 2, expected: '', replacement: 'x' }),
    error('INVALID_RANGE'),
  );
});

test('proposal batches validate completely and do not leave partial state', () => {
  const doc = { id: 'd', version: 0, content: 'alpha beta', suggestions: [] };
  assert.throws(
    () =>
      validateSuggestionBatch([
        { from: 0, to: 1, expected: 'a', replacement: 'A', operationId: 'same' },
        { from: 6, to: 7, expected: 'b', replacement: 'B', operationId: 'same' },
      ]),
    error('INVALID_INPUT'),
  );
  assert.throws(
    () =>
      proposeSuggestions(doc, {
        baseVersion: 0,
        suggestions: [
          { from: 0, to: 5, expected: 'alpha', replacement: 'A', operationId: '1' },
          { from: 1, to: 3, expected: 'lp', replacement: 'L', operationId: '2' },
        ],
      }),
    error('OVERLAPPING_SUGGESTION'),
  );
  assert.equal(doc.suggestions.length, 0);
});

test('accepting suggestions rebases later ranges and preserves insertion order', () => {
  const doc = {
    id: 'd',
    version: 0,
    content: 'alpha beta',
    suggestions: [
      suggestion('a', 0, 5, 'alpha', 'a much longer alpha', 1),
      suggestion('b', 6, 10, 'beta', 'BETA', 2),
    ],
  };
  assert.equal(
    applySuggestionDecision(doc, { suggestionId: 'a', decision: 'accept' }).status,
    'accepted',
  );
  assert.equal(doc.suggestions[1]!.from, 20);
  assert.equal(doc.suggestions[1]!.baseVersion, 1);
  assert.equal(
    applySuggestionDecision(doc, { suggestionId: 'b', decision: 'accept' }).status,
    'accepted',
  );
  assert.equal(doc.content, 'a much longer alpha BETA');
  assert.equal(
    applySuggestionDecision(doc, { suggestionId: 'b', decision: 'accept' }).status,
    'already_decided',
  );

  const insertions = {
    id: 'd',
    version: 0,
    content: 'ab',
    suggestions: [suggestion('i1', 1, 1, '', 'B', 1), suggestion('i2', 1, 1, '', 'C', 2)],
  };
  applySuggestionDecision(insertions, { suggestionId: 'i2', decision: 'accept' });
  applySuggestionDecision(insertions, { suggestionId: 'i1', decision: 'accept' });
  assert.equal(insertions.content, 'aBCb');
});

test('stale and overlapping decisions become conflicted without changing content', () => {
  const stale = {
    id: 'd',
    version: 3,
    content: 'changed',
    suggestions: [suggestion('s', 0, 5, 'alpha', 'A', 1)],
  };
  assert.deepEqual(applySuggestionDecision(stale, { suggestionId: 's', decision: 'accept' }), {
    id: 's',
    status: 'conflicted',
    version: 3,
  });
  assert.equal(stale.content, 'changed');
  assert.equal(stale.suggestions[0]!.status, 'conflicted');

  const overlaps = {
    id: 'd',
    version: 0,
    content: 'alpha',
    suggestions: [
      suggestion('first', 0, 1, 'a', 'A', 1),
      suggestion('second', 0, 5, 'alpha', 'ALPHA', 2),
    ],
  };
  applySuggestionDecision(overlaps, { suggestionId: 'first', decision: 'accept' });
  assert.equal(overlaps.suggestions[1]!.status, 'conflicted');
});

test('decision batches are validated and conflict atomically', () => {
  const decisions: DecisionInput[] = [
    { docId: 'd', suggestionId: 'a', operationId: 'op-a', decision: 'accept' },
    { docId: 'd', suggestionId: 'b', operationId: 'op-b', decision: 'accept' },
  ];
  const doc = {
    id: 'd',
    version: 0,
    content: 'alpha beta',
    suggestions: [suggestion('a', 0, 5, 'alpha', 'A', 1), suggestion('b', 6, 10, 'wrong', 'B', 2)],
  };
  assert.equal(validateDecisionBatch(decisions).length, 2);
  assert.throws(() => evaluateSuggestionBatch(doc, decisions), error('DECISION_CONFLICT'));
  assert.equal(doc.content, 'alpha beta');
  assert.equal(doc.suggestions[0]!.status, 'pending');
  assert.throws(
    () =>
      validateDecisionBatch([
        { ...decisions[0]!, docId: 'd' },
        { ...decisions[1]!, docId: 'other' },
      ]),
    error('INVALID_INPUT'),
  );
});

test('direct editing requires a current version and no active review work', () => {
  const doc: SuggestionDocumentState = {
    id: 'd',
    version: 0,
    content: 'old',
    suggestions: [],
    comments: [],
  };
  assert.equal(canEditDocument(doc), true);
  assert.equal(updateDocumentContent(doc, { baseVersion: 0, content: 'new' }).version, 1);
  assert.throws(
    () => updateDocumentContent(doc, { baseVersion: 0, content: 'stale' }),
    error('VERSION_CONFLICT'),
  );
  doc.suggestions.push(suggestion('pending', 0, 1, 'n', 'N', 1));
  assert.equal(canEditDocument(doc), false);
  assert.throws(
    () => updateDocumentContent(doc, { baseVersion: 1, content: 'another' }),
    error('EDIT_REQUIRES_UNANNOTATED_DOCUMENT'),
  );
});

test('canonical comments recover a replaced quote using context and reject ambiguous locations', () => {
  const before = 'left ';
  const after = ' right';
  const replacement = 'edited';
  const text = `${before}${replacement}${after}`;
  const legacy = {
    quote: 'original',
    anchor: {
      from: before.length,
      to: before.length + 'original'.length,
      version: 1,
    },
    contextBefore: before,
    contextAfter: after,
  };
  assert.deepEqual(resolveCommentAnchor(text, legacy, 2), {
    from: before.length,
    to: before.length + replacement.length,
  });
  assert.deepEqual(resolveCommentAnchor(text, { ...legacy, contextBefore: '' }, 2), {
    from: 0,
    to: before.length + replacement.length,
  });
  assert.deepEqual(resolveCommentAnchor(text, { ...legacy, contextAfter: '' }, 2), {
    from: before.length,
    to: text.length,
  });
  assert.equal(resolveCommentAnchor(`${text}${text}`, legacy, 2), null);
  assert.equal(resolveCommentAnchor('surrounding text also changed', legacy, 2), null);
  assert.equal(
    resolveCommentAnchor(text, { ...legacy, anchor: { ...legacy.anchor, version: Number.NaN } }, 2),
    null,
  );
});

test('comment selection, relocation, linking and deletion use shared rules', () => {
  const doc: CommentDocumentState & SuggestionDocumentState = {
    id: 'd',
    version: 0,
    content: 'before quoted text after',
    suggestions: [suggestion('s', 0, 1, 'b', 'B', 1)],
    comments: [],
  };
  const anchor = validateCommentSelection(doc, {
    quote: 'quoted text',
    body: ' note ',
    anchor: { from: 7, to: 18, version: 0 },
  });
  assert.equal(anchor.before, 'before ');
  assert.throws(
    () =>
      validateCommentSelection(doc, {
        quote: 'wrong',
        body: 'note',
        anchor: { from: 7, to: 18, version: 0 },
      }),
    error('ANCHOR_STALE'),
  );
  const comment = {
    id: 'c',
    quote: 'quoted text',
    anchor: { from: 7, to: 18, version: 0 },
    contextBefore: 'before ',
    contextAfter: ' after',
  };
  assert.deepEqual(resolveCommentAnchor('before a quoted text after', comment, 1), {
    from: 9,
    to: 20,
  });
  doc.comments.push({
    id: 'c',
    docId: 'd',
    quote: 'quoted text',
    body: 'note',
    status: 'pending',
    anchor: { from: 7, to: 18, version: 0 },
    contextBefore: 'before ',
    contextAfter: ' after',
    processing: {
      status: 'pending',
      suggestionIds: [],
      reason: null,
      operationId: null,
      updatedAt: null,
    },
    createdAt: null,
  });
  assert.equal(
    linkSuggestionsToComment(doc, { commentId: 'c', suggestionIds: ['s'], operationId: 'complete' })
      .replay,
    false,
  );
  assert.equal(doc.comments[0]!.status, 'processed');
  assert.equal(deleteComment(doc, 'c').deleted, true);
  assert.throws(() => deleteComment(doc, 'c'), error('COMMENT_NOT_FOUND'));
  const created = createComment(
    { id: 'd', content: 'hello world', version: 4, comments: [] },
    { quote: 'world', body: ' note ', anchor: { from: 6, to: 11 } },
    { createId: () => 'new-comment', createdAt: () => 'now' },
  );
  assert.equal(created.comment.id, 'new-comment');
  assert.equal(created.comment.body, 'note');
  assert.equal(created.comment.anchor.version, 4);
  assert.throws(
    () => assertDocumentCanBeDeleted({ comments: [{ status: 'sending' }] }),
    error('COMMENT_BUSY'),
  );
  assert.equal(assertDocumentCanBeDeleted({ comments: [] }), true);
  assert.throws(() => selectSuggestions([], 'unknown'), error('INVALID_INPUT'));
});

test('tree rules validate parents, cycles, order and non-empty deletion', () => {
  const tree: Pick<ReviewTree, 'nodes'> = {
    nodes: [
      {
        id: 'f1',
        kind: 'folder',
        parentId: null,
        sortOrder: 0,
        name: 'F1',
        createdAt: '',
        updatedAt: '',
      },
      {
        id: 'f2',
        kind: 'folder',
        parentId: 'f1',
        sortOrder: 0,
        name: 'F2',
        createdAt: '',
        updatedAt: '',
      },
      {
        id: 'document:d',
        kind: 'document',
        documentId: 'd',
        parentId: 'f1',
        sortOrder: 1,
        createdAt: '',
        updatedAt: '',
      },
    ],
  };
  assert.throws(
    () => applyTreeCommand(tree, { type: 'deleteFolder', nodeId: 'f1' }),
    error('FOLDER_NOT_EMPTY'),
  );
  assert.throws(
    () => applyTreeCommand(tree, { type: 'moveNode', nodeId: 'f1', parentId: 'f2' }),
    error('INVALID_INPUT'),
  );
  const moved = applyTreeCommand(tree, { type: 'moveNode', nodeId: 'document:d', parentId: 'f2' });
  assert.equal(moved.nodes.find((item) => item.id === 'document:d')?.parentId, 'f2');
  const renamed = applyTreeCommand(tree, { type: 'renameFolder', nodeId: 'f2', name: '  Child  ' });
  assert.equal('name' in renamed.result ? renamed.result.name : undefined, 'Child');
  const deleted = applyTreeCommand(
    {
      nodes: [
        {
          id: 'f',
          kind: 'folder',
          parentId: null,
          sortOrder: 0,
          name: 'F',
          createdAt: '',
          updatedAt: '',
        },
      ],
    },
    { type: 'deleteFolder', nodeId: 'f' },
  );
  assert.equal(deleted.nodes.length, 0);
});

test('document and collaboration rules are host-independent', () => {
  const content = normalizeDocumentContent({ title: '  Hello  ' });
  assert.equal(content, '# Hello\n\n\n');
  assert.equal(documentTitle(content, 'd'), 'Hello');
  assert.throws(
    () => normalizeDocumentContent({ title: 'x', content: 'y' }),
    error('INVALID_INPUT'),
  );
  assert.equal(
    nextTreeOrder([
      { parentId: null, sortOrder: 0 },
      { parentId: 'f', sortOrder: 4 },
    ]),
    1,
  );
  assert.equal(
    updateCollaborationInstructions({
      scope: 'global',
      content: '  use concise language  ',
      baseVersion: 0,
    }).content,
    'use concise language',
  );
  assert.throws(
    () =>
      updateCollaborationInstructions({
        scope: 'document',
        docId: 'd',
        content: 'x',
        baseVersion: 0,
        currentVersion: 1,
      }),
    error('VERSION_CONFLICT'),
  );
  const model = {
    id: 'd',
    content: '# Title',
    title: 'Title',
    version: 2,
    revision: 8,
    suggestions: [suggestion('s', 0, 1, '#', '!', 1)],
    comments: [],
  };
  assert.deepEqual(documentSummary(model), {
    id: 'd',
    title: 'Title',
    version: 2,
    revision: 8,
    pending: 1,
    createdAt: null,
    updatedAt: null,
  });
  assert.equal(selectReviewSuggestions(model, 'pending').suggestions.length, 1);
  assert.equal(presentReviewDocument(model).editable, false);
});
