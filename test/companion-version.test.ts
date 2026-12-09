import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareCompanionVersions } from '../apps/browser-extension/companion-version.ts';

test('companion versions compare stable numeric parts', () => {
  assert.equal(compareCompanionVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareCompanionVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareCompanionVersions('1.2.3', '2.0.0'), -1);
});

test('companion version comparison rejects prerelease and malformed values', () => {
  assert.equal(compareCompanionVersions('1.2.3-rc.1', '1.2.3'), null);
  assert.equal(compareCompanionVersions('01.2.3', '1.2.3'), null);
});
