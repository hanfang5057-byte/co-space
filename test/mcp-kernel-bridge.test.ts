import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dispatchKernelBridgeCall,
  MCP_KERNEL_BRIDGE_VERSION,
  packKernelArguments,
  unpackKernelArguments,
} from '../packages/transport-mcp/kernel-bridge.ts';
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

test('the MCP kernel bridge dispatches the complete operation set over the real kernel', async (t) => {
  const { harness, dispose } = createHarness('SQLite');
  t.after(() => {
    harness.close();
    dispose();
  });
  const { kernel } = harness;
  const call = async <T = unknown>(method: string, args: unknown[]): Promise<T> =>
    dispatchKernelBridgeCall(
      kernel,
      method,
      unpackKernelArguments(packKernelArguments(args)),
    ) as Promise<T>;

  const created = await call<{ id: string }>('createDocument', [
    { content: '# Bridge\n\nbody', operationId: 'bridge-create' },
  ]);
  const read = await call<{ id: string; content: string; version: number }>('readReviewDocument', [
    created.id,
  ]);
  assert.equal(read.id, created.id);
  const start = read.content.indexOf('body');
  const comment = await kernel.createComment({
    docId: created.id,
    quote: 'body',
    body: 'Please revise',
    anchor: { from: start, to: start + 4, version: read.version },
    operationId: 'bridge-comment',
  });
  const proposal = await call<{ suggestion: { expected: string }; revision: number }>(
    'proposeWithComment',
    [
      {
        docId: created.id,
        baseVersion: read.version,
        from: start,
        to: start + 4,
        expected: 'body',
        replacement: 'text',
        operationId: 'bridge-propose',
        commentId: comment.id,
      },
    ],
  );
  assert.equal(proposal.suggestion.expected, 'body');
  assert.deepEqual(Object.keys(proposal), ['docId', 'id', 'version', 'suggestion', 'revision']);
  assert.equal(typeof proposal.revision, 'number');
  const history = await call<{ suggestions: unknown[] }>('listSuggestions', [
    created.id,
    'pending',
  ]);
  assert.equal(history.suggestions.length, 1);

  const batchDocument = await call<{ id: string }>('createDocument', [
    { content: '# Batch\n\none two', operationId: 'bridge-batch-create' },
  ]);
  const batchRead = await call<{ id: string; content: string; version: number }>(
    'readReviewDocument',
    [batchDocument.id],
  );
  const one = batchRead.content.indexOf('one');
  const two = batchRead.content.indexOf('two');
  const batch = await call<{ results: unknown[]; revision: number }>('proposeBatchWithComment', [
    {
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
    },
  ]);
  assert.equal(batch.results.length, 2);
  assert.deepEqual(Object.keys(batch), ['docId', 'baseVersion', 'results', 'revision']);
  assert.equal(typeof batch.revision, 'number');

  await kernel.saveInstructions({
    scope: 'global',
    content: 'Be concise',
    baseVersion: 0,
    operationId: 'bridge-instructions',
  });
  const global = await call<{ content: string } | null>('readInstructions', ['global']);
  const document = await call<unknown>('readInstructions', ['document', created.id]);
  assert.equal(global?.content, 'Be concise');
  assert.equal(document, null);

  const tree = await call<{ documents: unknown[] }>('getTreeSnapshot', []);
  assert.equal(tree.documents.length, 2);
  await assert.rejects(
    call('createDocument', [
      { content: '# Too late', baseTreeRevision: 0, operationId: 'bridge-conflict' },
    ]),
    { code: 'TREE_CONFLICT' },
  );
});
