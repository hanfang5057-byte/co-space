import test from 'node:test';
import assert from 'node:assert/strict';
import { displayBuildVersion } from '../packages/review-ui/src/build-version.ts';
import {
  EXTENSION_BUILD_KIND,
  EXTENSION_DEBUG_BUILD,
  extensionDisplayVersion,
} from '../apps/browser-extension/build-info.ts';

test('version display marks debug builds without changing release labels', () => {
  assert.equal(displayBuildVersion('0.2.5+local.20261204T1220Z'), '0.2.5');
  assert.equal(displayBuildVersion('0.2.5', true), '0.2.5-dev');
  assert.equal(displayBuildVersion('0.2.5-dev', true), '0.2.5-dev');
  assert.equal(displayBuildVersion('development', true), 'development');
});

test('extension version marks only debug builds without changing the manifest version', () => {
  assert.equal(extensionDisplayVersion('0.1.7', false), '0.1.7');
  assert.equal(extensionDisplayVersion('0.1.7', true), '0.1.7-dev');
  assert.equal(extensionDisplayVersion('0.1.7-dev', true), '0.1.7-dev');
  assert.equal(EXTENSION_DEBUG_BUILD, false);
  assert.equal(EXTENSION_BUILD_KIND, 'release');
});
