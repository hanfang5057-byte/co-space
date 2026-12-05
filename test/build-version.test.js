import test from 'node:test';
import assert from 'node:assert/strict';
import { displayBuildVersion } from '../packages/review-ui/src/build-version.js';

test('version display marks debug builds without changing release labels', () => {
  assert.equal(displayBuildVersion('0.2.5+local.20261204T1220Z'), '0.2.5');
  assert.equal(displayBuildVersion('0.2.5', true), '0.2.5-dev');
  assert.equal(displayBuildVersion('0.2.5-dev', true), '0.2.5-dev');
  assert.equal(displayBuildVersion('development', true), 'development');
});
