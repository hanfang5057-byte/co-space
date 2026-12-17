import assert from 'node:assert/strict';
import test from 'node:test';
import type { ReviewApiResultMap } from '@cospace/adapter-contract';
import type { ReviewKernel, SuggestionBatchInput, SuggestionInput } from '@cospace/review-core';
import { createToolSpecs } from '../packages/transport-mcp/handlers.ts';
import type { KernelBridgeTransport } from '../packages/transport-mcp/kernel-bridge.ts';
import type { ReviewToolService } from '../packages/transport-mcp/service.ts';

function compileValidCalls(
  service: ReviewToolService,
  suggestion: SuggestionInput,
  batch: SuggestionBatchInput,
): void {
  const document: Promise<ReviewApiResultMap['readDocument']> = service.readDocument('document-1');
  void service.readCollaboration('document-1');
  void service.getTreeSnapshot();
  void service.listSuggestions('document-1', 'pending');
  void service.propose(suggestion);
  void service.proposeBatch(batch);
  void service.createDocument({ content: '# Document', operationId: 'operation-1' });
  void document;
}

function compileInvalidCalls(service: ReviewToolService, raw: object): void {
  // @ts-expect-error the service port has no such operation
  void service.deleteEverything('document-1');
  // @ts-expect-error document ids are strings
  void service.readDocument(123);
  // @ts-expect-error every required positional argument must be present
  void service.readDocument();
  // @ts-expect-error proposal input is not a partial record
  void service.propose({ docId: 'document-1', operationId: 'operation-1' });
  // @ts-expect-error the result type is the contract document, not an arbitrary string
  const wrongResult: Promise<string | null> = service.readDocument('document-1');
  // @ts-expect-error a broad object cannot silently become the service port
  const bypass: ReviewToolService = raw;
  // @ts-expect-error tool registration accepts only the authoritative service port
  createToolSpecs(raw);
  void wrongResult;
  void bypass;
}

function compileIncompleteAdapter(partial: Omit<ReviewToolService, 'propose'>): void {
  // @ts-expect-error every required service capability must be implemented
  const complete: ReviewToolService = partial;
  void complete;
}

function compileKernelBypass(kernel: ReviewKernel): void {
  // @ts-expect-error the raw kernel is not the authoritative MCP service port
  createToolSpecs(kernel);
}

function returnsWrongShape(): Promise<string> {
  return Promise.resolve('not a tree snapshot');
}

function compileWrongAdapterReturn(): void {
  // @ts-expect-error a service adapter result must match its port method
  const invalidAdapter: ReviewToolService['getTreeSnapshot'] = returnsWrongShape;
  void invalidAdapter;
}

function compileUnconfirmedOptionalCapability(
  optional: Partial<ReviewToolService>,
  suggestion: SuggestionInput,
): void {
  // @ts-expect-error an optional capability must be confirmed before it is called
  void optional.propose(suggestion);
  if (optional.propose) void optional.propose(suggestion);
}

function compileBridgeCalls(
  transport: KernelBridgeTransport,
  suggestion: SuggestionInput,
  batch: SuggestionBatchInput,
): void {
  void transport('readDocument', ['document-1']);
  void transport('readInstructions', ['document', 'document-1']);
  void transport('getTreeSnapshot', []);
  void transport('listSuggestions', ['document-1', 'pending']);
  void transport('propose', [suggestion]);
  void transport('proposeWithComment', [{ ...suggestion, commentId: 'comment-1' }]);
  void transport('proposeBatchWithComment', [batch]);
  // @ts-expect-error unknown bridge method
  void transport('deleteDocument', ['document-1']);
  // @ts-expect-error missing required document argument
  void transport('readDocument', []);
  // @ts-expect-error document argument must be a string
  void transport('readDocument', [123]);
  // @ts-expect-error instruction scope is constrained
  void transport('readInstructions', ['workspace']);
  // @ts-expect-error a proposal answering a comment needs the comment id
  void transport('proposeWithComment', [suggestion]);
  // @ts-expect-error batch input does not match a single suggestion
  void transport('proposeBatchWithComment', [suggestion]);
}

test('the typed service port negative suite is part of the workspace typecheck', () => {
  assert.equal(typeof compileValidCalls, 'function');
  assert.equal(typeof compileInvalidCalls, 'function');
  assert.equal(typeof compileIncompleteAdapter, 'function');
  assert.equal(typeof compileKernelBypass, 'function');
  assert.equal(typeof compileWrongAdapterReturn, 'function');
  assert.equal(typeof compileUnconfirmedOptionalCapability, 'function');
  assert.equal(typeof compileBridgeCalls, 'function');
});
