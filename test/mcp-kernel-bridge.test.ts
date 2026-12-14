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
  assert.equal((await kernel.readReviewDocument(document.id))?.id, document.id);
});
