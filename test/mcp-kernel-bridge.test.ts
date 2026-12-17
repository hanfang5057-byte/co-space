import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dispatchKernelBridgeCall,
  MCP_KERNEL_BRIDGE_VERSION,
  packKernelArguments,
  unpackKernelArguments,
} from '../packages/transport-mcp/kernel-bridge.ts';
import { createKernelBridgeReviewToolService } from '../apps/browser-extension/mcp-service.ts';
import { createHarness } from './support/storage.ts';

test('the MCP kernel bridge accepts only versioned, bounded argument envelopes', () => {
  const args = ['doc-1', { version: 1 }];
  const envelope = packKernelArguments(args);
  assert.deepEqual(unpackKernelArguments(envelope), args);
  assert.throws(() => packKernelArguments([1, 2, 3, 4, 5]), { code: 'INVALID_INPUT' });

  for (const invalid of [
    null,
    'legacy payload',
    [],
    { ...envelope, kernelBridgeVersion: MCP_KERNEL_BRIDGE_VERSION + 1 },
    { ...envelope, kernelArguments: {} },
    { ...envelope, kernelArguments: [1, 2, 3, 4, 5] },
    { ...envelope, method: 'readDocument' },
  ]) {
    assert.throws(() => unpackKernelArguments(invalid), { code: 'INVALID_INPUT' });
  }
});

test('the MCP kernel bridge dispatches review aliases and refuses operations outside its contract', async (t) => {
  const { harness, dispose } = createHarness('SQLite');
  t.after(() => {
    harness.close();
    dispose();
  });
  const { kernel } = harness;
  const document = await kernel.createDocument({
    content: 'Bridge review',
    operationId: 'bridge-test',
  });
  const readArgs = unpackKernelArguments(packKernelArguments([document.id]));
  assert.deepEqual(
    await dispatchKernelBridgeCall(kernel, 'readDocument', readArgs),
    await kernel.readReviewDocument(document.id),
  );
  assert.deepEqual(
    await dispatchKernelBridgeCall(kernel, 'getTreeSnapshot', []),
    await kernel.readTree(),
  );
  assert.throws(() => dispatchKernelBridgeCall(kernel, 'deleteDocument', readArgs), {
    code: 'METHOD_NOT_FOUND',
  });
  assert.throws(() => dispatchKernelBridgeCall(kernel, 'readReviewDocument', [123]), {
    code: 'INVALID_INPUT',
  });
  assert.equal((await kernel.readReviewDocument(document.id))?.id, document.id);
});

test('the browser bridge adapter exposes the complete typed service port over the real kernel', async (t) => {
  const { harness, dispose } = createHarness('SQLite');
  t.after(() => {
    harness.close();
    dispose();
  });
  const { kernel } = harness;
  const service = createKernelBridgeReviewToolService(async (method, args) =>
    dispatchKernelBridgeCall(kernel, method, unpackKernelArguments(packKernelArguments(args))),
  );

  const created = await service.createDocument({
    content: '# Bridge\n\nbody',
    operationId: 'bridge-create',
  });
  const read = await service.readDocument(created.id);
  assert.ok(read);
  const start = read.content.indexOf('body');
  const comment = await kernel.createComment({
    docId: created.id,
    quote: 'body',
    body: 'Please revise',
    anchor: { from: start, to: start + 4, version: read.version },
    operationId: 'bridge-comment',
  });
  const proposal = await service.propose({
    docId: created.id,
    baseVersion: read.version,
    from: start,
    to: start + 4,
    expected: 'body',
    replacement: 'text',
    operationId: 'bridge-propose',
    commentId: comment.id,
  });
  assert.equal(proposal.suggestion.expected, 'body');
  assert.deepEqual(Object.keys(proposal), ['docId', 'id', 'version', 'suggestion', 'revision']);
  assert.equal(typeof proposal.revision, 'number');
  const history = await service.listSuggestions(created.id, 'pending');
  assert.equal(history?.suggestions.length, 1);

  const batchDocument = await service.createDocument({
    content: '# Batch\n\none two',
    operationId: 'bridge-batch-create',
  });
  const batchRead = await service.readDocument(batchDocument.id);
  assert.ok(batchRead);
  const one = batchRead.content.indexOf('one');
  const two = batchRead.content.indexOf('two');
  const batch = await service.proposeBatch({
    docId: batchDocument.id,
    baseVersion: batchRead.version,
    suggestions: [
      {
        from: one,
        to: one + 3,
        expected: 'one',
        replacement: 'ONE',
        operationId: 'bridge-batch-one',
      },
      {
        from: two,
        to: two + 3,
        expected: 'two',
        replacement: 'TWO',
        operationId: 'bridge-batch-two',
      },
    ],
  });
  assert.equal(batch.results.length, 2);
  assert.deepEqual(Object.keys(batch), ['docId', 'baseVersion', 'results', 'revision']);
  assert.equal(typeof batch.revision, 'number');

  await kernel.saveInstructions({
    scope: 'global',
    content: 'Be concise',
    baseVersion: 0,
    operationId: 'bridge-instructions',
  });
  const collaboration = await service.readCollaboration(created.id);
  assert.equal(collaboration.global?.content, 'Be concise');
  assert.equal(collaboration.document, null);

  const tree = await service.getTreeSnapshot();
  assert.equal(tree.documents.length, 2);
  await assert.rejects(
    service.createDocument({
      content: '# Too late',
      baseTreeRevision: 0,
      operationId: 'bridge-conflict',
    }),
    { code: 'TREE_CONFLICT' },
  );
});
