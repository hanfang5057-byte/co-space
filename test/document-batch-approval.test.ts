import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHostApi } from '../packages/host-api/src/index.ts';
import { REVIEW_CARD_ACTION, createReviewCardKind } from '../adapters/dsh/server/review-card.ts';
import { createServices } from './support/node-services.ts';

test('a batch approval is bound to the confirmed revision and exact pending suggestion IDs', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-batch-approval-'));
  const services = createServices(home);
  let prompts = 0;
  const host = createHostApi({
    kernel: services.kernel,
    prompt: async () => {
      prompts += 1;
      return { accepted: true };
    },
    resolveTarget: async () => ({ sessionId: 'session-1' }),
  });
  try {
    const created = await host.dispatch('createDocument', {
      content: 'one two three four five',
      operationId: 'approval-create',
    });
    const docId = created.id;
    const proposals = [
      { from: 0, to: 3, expected: 'one', replacement: 'ONE' },
      { from: 4, to: 7, expected: 'two', replacement: 'TWO' },
      { from: 8, to: 13, expected: 'three', replacement: 'THREE' },
      { from: 14, to: 18, expected: 'four', replacement: 'FOUR' },
      { from: 19, to: 23, expected: 'five', replacement: 'FIVE' },
    ].map((item, index) =>
      services.kernel.propose({
        docId,
        baseVersion: 0,
        ...item,
        operationId: `approval-propose-${index + 1}`,
      }),
    );
    const ids = proposals.map((item) => String(item.suggestion.id));

    // Another window handles two of the five suggestions first.
    for (const index of [0, 1]) {
      const result = await host.dispatch('decide', {
        docId,
        suggestionId: ids[index]!,
        decision: 'accept',
        operationId: `approval-other-${index + 1}`,
      });
      assert.equal(result.status, 'accepted');
    }
    const afterTwo = await host.dispatch('readDocument', { docId });
    assert.ok(afterTwo);
    const remaining = afterTwo.suggestions.map((item) => String(item.id));
    assert.deepEqual(remaining, [ids[2], ids[3], ids[4]]);
    const confirmedRevision = afterTwo.revision!;

    // A change after the user's confirmation must make the old snapshot fail
    // atomically, without applying any of the requested approvals.
    await host.dispatch('decide', {
      docId,
      suggestionId: ids[2]!,
      decision: 'accept',
      operationId: 'approval-race-change',
    });
    const raced = await host.dispatch('readDocument', { docId });
    assert.ok(raced);
    const contentBeforeRace = raced.content;
    const revisionBeforeRace = raced.revision!;
    await assert.rejects(
      host.dispatch('decideBatch', {
        docId,
        revision: confirmedRevision,
        suggestionIds: remaining,
        operationId: 'approval-stale-snapshot',
      }),
      (error: unknown) => (error as { code?: string }).code === 'VERSION_CONFLICT',
    );
    const afterRace = await host.dispatch('readDocument', { docId });
    assert.ok(afterRace);
    assert.equal(afterRace.content, contentBeforeRace);
    assert.equal(afterRace.revision, revisionBeforeRace);
    assert.deepEqual(
      afterRace.suggestions.map((item) => String(item.id)),
      [ids[3], ids[4]],
    );

    // The current revision still rejects a set containing an already-decided ID.
    await assert.rejects(
      host.dispatch('decideBatch', {
        docId,
        revision: afterRace.revision!,
        suggestionIds: [ids[2]!, ids[3]!],
        operationId: 'approval-stale-id-set',
      }),
      (error: unknown) => (error as { code?: string }).code === 'DECISION_CONFLICT',
    );
    const afterRejectedSet = await host.dispatch('readDocument', { docId });
    assert.ok(afterRejectedSet);
    assert.equal(afterRejectedSet.revision, revisionBeforeRace);
    assert.equal(afterRejectedSet.content, contentBeforeRace);

    // Rechecking the latest snapshot and confirming the remaining two succeeds.
    const approved = await host.dispatch('decideBatch', {
      docId,
      revision: afterRace.revision!,
      suggestionIds: [ids[3]!, ids[4]!],
      operationId: 'approval-confirmed-snapshot',
    });
    assert.deepEqual(
      approved.results.map((item) => item.status),
      ['accepted', 'accepted'],
    );
    assert.equal(approved.document?.content, 'ONE TWO THREE FOUR FIVE');
    assert.equal(approved.document?.editable, true);
    assert.equal(approved.document?.suggestions.length, 0);
    assert.equal(approved.document?.version, 5);
    assert.equal(prompts, 0, 'approving suggestions must not send an Agent request');

    const replay = await host.dispatch('decideBatch', {
      docId,
      revision: afterRace.revision!,
      suggestionIds: [ids[3]!, ids[4]!],
      operationId: 'approval-confirmed-snapshot',
    });
    assert.deepEqual(replay, approved, 'a retried approval replays without deciding twice');
  } finally {
    host.close();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('the DSH card action carries its confirmed snapshot through the real host API and records acceptance', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-card-approval-'));
  const services = createServices(home);
  const host = createHostApi({
    kernel: services.kernel,
    prompt: async () => ({ accepted: true }),
    resolveTarget: async () => ({ sessionId: 'session-1' }),
  });
  try {
    const created = await host.dispatch('createDocument', {
      content: 'one two three',
      operationId: 'card-approval-create',
    });
    const docId = created.id;
    const first = services.kernel.propose({
      docId,
      baseVersion: 0,
      from: 0,
      to: 3,
      expected: 'one',
      replacement: 'ONE',
      operationId: 'card-approval-propose-1',
    });
    const second = services.kernel.propose({
      docId,
      baseVersion: 0,
      from: 4,
      to: 7,
      expected: 'two',
      replacement: 'TWO',
      operationId: 'card-approval-propose-2',
    });
    const ids = [String(first.suggestion.id), String(second.suggestion.id)];
    const before = await host.dispatch('readDocument', { docId });
    assert.ok(before);
    const recorded: Array<{ phase?: string; data?: unknown }> = [];
    const kind = createReviewCardKind({
      space: { decideBatch: (input) => host.dispatch('decideBatch', input) },
      record: (_agent, decision) => recorded.push(decision),
    });
    const proposal = {
      cardId: 'card-1',
      action: REVIEW_CARD_ACTION,
      details: { docId, suggestionIds: ids },
    };
    const result = await kind.act({}, proposal, 'accept-all', {
      revision: before.revision!,
      suggestionIds: ids,
    });
    assert.equal(result.status, 'settled');
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0]!.phase, 'accepted');
    assert.deepEqual(recorded[0]!.data, { docId, accepted: 2, failed: 0 });
    const after = await host.dispatch('readDocument', { docId });
    assert.equal(after?.content, 'ONE TWO three');
    assert.equal(after?.title, 'ONE TWO three');
    assert.equal(after?.suggestions.length, 0);

    // A stale payload is refused without a record and without any write.
    const stale = await kind.act({}, proposal, 'accept-all', {
      revision: before.revision! + 10,
      suggestionIds: ids,
    });
    assert.equal(stale.status, 'refused');
    assert.equal(recorded.length, 1);
    const unchanged = await host.dispatch('readDocument', { docId });
    assert.equal(unchanged?.content, after?.content);
    assert.equal(unchanged?.revision, after?.revision);
  } finally {
    host.close();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});
