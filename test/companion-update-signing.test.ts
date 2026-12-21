import { generateKeyPairSync, verify } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCompanionAssets } from '../scripts/build-companion-assets.mts';
import {
  assertSigningKeyMatches,
  createSignedUpdateMetadata,
} from '../scripts/sign-companion-update.mts';
import { verifySignedUpdateMetadata } from '../scripts/verify-companion-update.mts';

/** Make a disposable release tree with an executable and embedded skill. */
async function fixture(): Promise<{
  root: string;
  directory: string;
  release: Awaited<ReturnType<typeof buildCompanionAssets>>['manifest'];
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-signing-test-'));
  const input = path.join(root, 'binaries');
  const skills = path.join(root, 'skills');
  await mkdir(path.join(input, 'darwin-arm64'), { recursive: true });
  await mkdir(path.join(skills, 'cospace-review'), { recursive: true });
  await writeFile(path.join(input, 'darwin-arm64', 'cospace-companion'), 'fixture binary');
  await writeFile(path.join(skills, 'cospace-review', 'SKILL.md'), 'fixture skill');
  const result = await buildCompanionAssets({
    input,
    skills,
    version: '1.2.3',
    output: path.join(root, 'output'),
  });
  return { root, directory: result.directory, release: result.manifest };
}

test('signed update metadata covers validated release assets', async () => {
  const release = await fixture();
  try {
    const keys = generateKeyPairSync('ed25519');
    const publicKeyHex = keys.publicKey
      .export({ format: 'der', type: 'spki' })
      .subarray(-32)
      .toString('hex');
    assert.doesNotThrow(() => assertSigningKeyMatches(keys.privateKey, publicKeyHex));
    assert.throws(() => assertSigningKeyMatches(keys.privateKey, 'ff'.repeat(32)));
    const result = await createSignedUpdateMetadata({
      ...release,
      sequence: 2,
      expiresAt: 4102444800,
      keyId: 'fixture-key',
      privateKey: keys.privateKey,
    });
    const verification = {
      ...result,
      publicKeyHex,
      keyId: 'fixture-key',
      release: release.release,
      directory: release.directory,
    };
    await verifySignedUpdateMetadata(verification);
    await assert.rejects(
      verifySignedUpdateMetadata({ ...verification, publicKeyHex: 'ff'.repeat(32) }),
    );
    const envelope: unknown = JSON.parse(result.signature.toString('utf8'));
    assert.ok(
      envelope &&
        typeof envelope === 'object' &&
        'signature' in envelope &&
        typeof envelope.signature === 'string',
    );
    assert.ok(
      verify(null, result.manifest, keys.publicKey, Buffer.from(envelope.signature, 'base64')),
    );
    assert.equal(
      verify(
        null,
        Buffer.concat([result.manifest, Buffer.from(' ')]),
        keys.publicKey,
        Buffer.from(envelope.signature, 'base64'),
      ),
      false,
    );
    const value: unknown = JSON.parse(result.manifest.toString('utf8'));
    assert.ok(
      value && typeof value === 'object' && 'assets' in value && Array.isArray(value.assets),
    );
    assert.equal(value.assets.length, 1);
    assert.equal(value.assets[0].unpackedSize, Buffer.byteLength('fixture binary'));
    const asset = release.release.assets[0];
    assert.ok(asset);
    await writeFile(path.join(release.directory, asset.file), 'tampered');
    await assert.rejects(verifySignedUpdateMetadata(verification));
    await assert.rejects(
      createSignedUpdateMetadata({
        ...release,
        sequence: 2,
        expiresAt: 4102444800,
        keyId: 'fixture-key',
        privateKey: keys.privateKey,
      }),
    );
  } finally {
    await rm(release.root, { recursive: true, force: true });
  }
});

test('signer rejects expired metadata, invalid key IDs and non-Ed25519 keys', async () => {
  const release = await fixture();
  try {
    const keys = generateKeyPairSync('ed25519');
    const options = {
      ...release,
      sequence: 1,
      expiresAt: 4102444800,
      keyId: 'fixture-key',
      privateKey: keys.privateKey,
    };
    await assert.rejects(createSignedUpdateMetadata({ ...options, expiresAt: 1 }));
    await assert.rejects(createSignedUpdateMetadata({ ...options, keyId: '../bad' }));
    const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await assert.rejects(createSignedUpdateMetadata({ ...options, privateKey: other.privateKey }));
    const manifest = await readFile(path.join(release.directory, 'manifest.json'));
    assert.ok(manifest.length > 0);
  } finally {
    await rm(release.root, { recursive: true, force: true });
  }
});

test('site publishes only signed metadata matching its rebuilt release assets', async () => {
  const fixtureRelease = await fixture();
  const keys = generateKeyPairSync('ed25519');
  const publicKeyHex = keys.publicKey
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('hex');
  const signed = await createSignedUpdateMetadata({
    ...fixtureRelease,
    sequence: 3,
    expiresAt: 4102444800,
    keyId: 'fixture-key',
    privateKey: keys.privateKey,
  });
  const files = new Map<string, Buffer>();
  for (const asset of fixtureRelease.release.assets) {
    files.set(asset.file, await readFile(path.join(fixtureRelease.directory, asset.file)));
    files.set(
      `${asset.file}.sha256`,
      await readFile(path.join(fixtureRelease.directory, `${asset.file}.sha256`)),
    );
  }
  files.set('manifest.json', await readFile(path.join(fixtureRelease.directory, 'manifest.json')));
  files.set('latest.json', await readFile(path.join(fixtureRelease.root, 'output/latest.json')));
  files.set('latest.txt', await readFile(path.join(fixtureRelease.root, 'output/latest.txt')));
  files.set(
    'SKILL.md',
    await readFile(path.join(fixtureRelease.directory, 'skills/cospace-review/SKILL.md')),
  );
  files.set(
    'SKILL.md.sha256',
    await readFile(path.join(fixtureRelease.directory, 'skills/cospace-review/SKILL.md.sha256')),
  );
  const keyFile = path.join(fixtureRelease.root, 'fixture.pem');
  await writeFile(keyFile, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
  });
  execFileSync(process.execPath, [
    'scripts/sign-companion-update.mts',
    '--directory',
    fixtureRelease.directory,
    '--sequence',
    '3',
    '--expires',
    '4102444800',
    '--key-id',
    'fixture-key',
    '--private-key',
    keyFile,
    '--public-key-hex',
    publicKeyHex,
  ]);
  files.set('manifest.sig', await readFile(path.join(fixtureRelease.directory, 'manifest.sig')));
  files.set('update.json', signed.manifest);
  files.set('update.sig', signed.signature);
  const server = createServer((request, response) => {
    const data = files.get((request.url ?? '').replace(/^\//, ''));
    if (!data) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'content-length': data.length });
    response.end(request.method === 'HEAD' ? undefined : data);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const run = (output: string): Promise<number | null> =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            'scripts/fetch-companion-assets.mts',
            '--base',
            `http://127.0.0.1:${address.port}`,
            '--version',
            '1.2.3',
            '--skills',
            path.join(fixtureRelease.root, 'skills'),
            '--output',
            output,
          ],
          {
            env: {
              ...process.env,
              COSPACE_UPDATE_KEY_ID: 'fixture-key',
              COSPACE_UPDATE_PUBLIC_KEY_HEX: publicKeyHex,
            },
            stdio: ['ignore', 'ignore', 'pipe'],
          },
        );
        child.stderr.resume();
        const timer = setTimeout(() => child.kill(), 20_000);
        child.on('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
    const output = path.join(fixtureRelease.root, 'site');
    assert.equal(await run(output), 0);
    assert.deepEqual(await readFile(path.join(output, 'update.json')), signed.manifest);
    assert.deepEqual(await readFile(path.join(output, '1.2.3/update.sig')), signed.signature);
    files.set('update.sig', Buffer.from('{}'));
    const rejected = path.join(fixtureRelease.root, 'rejected');
    assert.notEqual(await run(rejected), 0);
    await assert.rejects(readFile(path.join(rejected, 'update.json')));
  } finally {
    server.close();
    await once(server, 'close');
    await rm(fixtureRelease.root, { recursive: true, force: true });
  }
});
