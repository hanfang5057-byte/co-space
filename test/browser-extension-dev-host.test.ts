import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DEBUG_NATIVE_HOST_NAME,
  NATIVE_HOST_NAME,
  nativeHostNameFor,
} from '../apps/browser-extension/native-host-config.ts';
import {
  DEBUG_NATIVE_HOST_MANIFEST,
  browserHostLocations,
  extensionIdFromManifest,
  registerDebugHostInBrowserProfiles,
  unregisterDebugHostInBrowserProfiles,
} from '../scripts/lib/browser-extension-dev-host.mts';

test('debug builds select a separate Native Messaging host name', () => {
  assert.equal(nativeHostNameFor(false), NATIVE_HOST_NAME);
  assert.equal(nativeHostNameFor(true), DEBUG_NATIVE_HOST_NAME);
  assert.notEqual(DEBUG_NATIVE_HOST_NAME, NATIVE_HOST_NAME);
  assert.equal(DEBUG_NATIVE_HOST_MANIFEST, `${DEBUG_NATIVE_HOST_NAME}.json`);
});

test("browser host locations follow each platform's profile layout", () => {
  const chrome = (root: string) => ({
    root: path.normalize(root),
    directory: path.join(root, 'NativeMessagingHosts'),
  });
  assert.deepEqual(
    browserHostLocations('darwin', {}, '/Users/example')[0],
    chrome('/Users/example/Library/Application Support/Google/Chrome'),
  );
  assert.deepEqual(
    browserHostLocations('linux', { XDG_CONFIG_HOME: '/custom' }, '/home/example')[0],
    chrome('/custom/google-chrome'),
  );
  assert.deepEqual(
    browserHostLocations('linux', {}, '/home/example')[0],
    chrome('/home/example/.config/google-chrome'),
  );
});

test('debug host registration leaves the release registration untouched', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-host-'));
  try {
    const browserRoot = path.join(root, 'google-chrome');
    const directory = path.join(browserRoot, 'NativeMessagingHosts');
    await mkdir(directory, { recursive: true });
    const releaseFile = path.join(directory, `${NATIVE_HOST_NAME}.json`);
    await writeFile(releaseFile, '{"name":"release"}');
    const extensionId = extensionIdFromManifest({
      key: Buffer.from('development-key').toString('base64'),
    });
    const home = path.join(root, 'dev-home');
    const locations = [{ root: browserRoot, directory }];
    const registered = await registerDebugHostInBrowserProfiles(home, extensionId, locations);
    assert.deepEqual(registered, [path.join(directory, DEBUG_NATIVE_HOST_MANIFEST)]);
    const debugManifest = JSON.parse(
      await readFile(path.join(directory, DEBUG_NATIVE_HOST_MANIFEST), 'utf8'),
    ) as { name?: unknown; path?: unknown; allowed_origins?: unknown };
    assert.equal(debugManifest.name, DEBUG_NATIVE_HOST_NAME);
    assert.equal(debugManifest.path, path.join(home, 'companion'));
    assert.deepEqual(debugManifest.allowed_origins, [`chrome-extension://${extensionId}/`]);
    assert.equal(await readFile(releaseFile, 'utf8'), '{"name":"release"}');

    const removed = await unregisterDebugHostInBrowserProfiles(home, locations);
    assert.deepEqual(removed, [path.join(directory, DEBUG_NATIVE_HOST_MANIFEST)]);
    await assert.rejects(readFile(path.join(directory, DEBUG_NATIVE_HOST_MANIFEST), 'utf8'));
    assert.equal(await readFile(releaseFile, 'utf8'), '{"name":"release"}');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('unregister leaves a foreign debug registration alone', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-host-'));
  try {
    const browserRoot = path.join(root, 'google-chrome');
    const directory = path.join(browserRoot, 'NativeMessagingHosts');
    await mkdir(directory, { recursive: true });
    const foreign = path.join(directory, DEBUG_NATIVE_HOST_MANIFEST);
    await writeFile(foreign, JSON.stringify({ name: DEBUG_NATIVE_HOST_NAME, path: '/other' }));
    const removed = await unregisterDebugHostInBrowserProfiles(path.join(root, 'dev-home'), [
      { root: browserRoot, directory },
    ]);
    assert.deepEqual(removed, []);
    assert.equal(JSON.parse(await readFile(foreign, 'utf8')).path, '/other');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
