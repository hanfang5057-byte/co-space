/** Build detached, signed Companion update metadata from validated release assets. */
import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  parseCompanionManifest,
  readCompanionArchiveBinary,
  sha256Hex,
  type CompanionManifest,
} from './build-companion-assets.mts';
import { verifySignedUpdateMetadata } from './verify-companion-update.mts';

const maxManifestBytes = 256 * 1024;
const maxAssetBytes = 128 * 1024 * 1024;
const ed25519SpkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');

/** Verify that the signing secret corresponds to the public key baked into the binary. */
export function assertSigningKeyMatches(privateKey: KeyObject, publicKeyHex: string): void {
  if (
    !/^[0-9a-f]{64}$/.test(publicKeyHex) ||
    privateKey.type !== 'private' ||
    privateKey.asymmetricKeyType !== 'ed25519'
  )
    throw new Error('invalid Ed25519 signing or trusted public key');
  const encoded = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  if (
    encoded.length !== ed25519SpkiPrefix.length + 32 ||
    !encoded.subarray(0, ed25519SpkiPrefix.length).equals(ed25519SpkiPrefix) ||
    encoded.subarray(ed25519SpkiPrefix.length).toString('hex') !== publicKeyHex
  )
    throw new Error('signing key does not match the trusted public key');
}

/** Inputs to a signed release manifest. The signing key stays outside the repository. */
export interface SignedUpdateOptions {
  /** Parsed and validated existing distribution manifest. */
  release: CompanionManifest;
  /** Directory containing exactly the release's versioned assets. */
  directory: string;
  /** Monotonic release sequence, allocated by the release process. */
  sequence: number;
  /** Expiry timestamp in seconds since the Unix epoch. */
  expiresAt: number;
  /** Stable identifier for the trusted public key. */
  keyId: string;
  /** Ed25519 private key supplied by the signing environment. */
  privateKey: KeyObject;
}

/** Exact signed bytes and detached signature envelope. */
export interface SignedUpdateMetadata {
  /** UTF-8 manifest bytes covered by the signature. */
  manifest: Buffer;
  /** UTF-8 JSON signature envelope. */
  signature: Buffer;
}

/** Verify every source archive and sign bounded update metadata. */
export async function createSignedUpdateMetadata(
  options: SignedUpdateOptions,
): Promise<SignedUpdateMetadata> {
  if (!Number.isSafeInteger(options.sequence) || options.sequence <= 0)
    throw new Error('release sequence must be a positive safe integer');
  if (
    !Number.isSafeInteger(options.expiresAt) ||
    options.expiresAt <= Math.floor(Date.now() / 1000)
  )
    throw new Error('release expiration must be a future Unix timestamp');
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(options.keyId))
    throw new Error('invalid signing key identifier');
  if (options.privateKey.type !== 'private' || options.privateKey.asymmetricKeyType !== 'ed25519')
    throw new Error('an Ed25519 private signing key is required');
  const release = parseCompanionManifest(options.release);
  const assets = [];
  for (const asset of release.assets) {
    const archivePath = path.join(options.directory, asset.file);
    const info = await stat(archivePath);
    if (!info.isFile() || info.size !== asset.size || info.size <= 0 || info.size > maxAssetBytes)
      throw new Error(`invalid release archive size: ${asset.file}`);
    const archive = await readFile(archivePath);
    if (sha256Hex(archive) !== asset.sha256)
      throw new Error(`invalid release digest: ${asset.file}`);
    const binary = readCompanionArchiveBinary(archive, asset);
    if (binary.byteLength === 0 || binary.byteLength > maxAssetBytes)
      throw new Error(`invalid release executable size: ${asset.file}`);
    assets.push({ ...asset, unpackedSize: binary.byteLength });
  }
  if (assets.length === 0 || assets.length > 5) throw new Error('invalid release asset count');
  const manifest = Buffer.from(
    `${JSON.stringify({
      schemaVersion: 1,
      sequence: options.sequence,
      version: release.companionVersion,
      expiresAt: options.expiresAt,
      bridgeProtocol: release.bridgeProtocol,
      managementProtocol: { min: 1, max: 1 },
      assets,
    })}\n`,
  );
  if (manifest.length > maxManifestBytes) throw new Error('update manifest exceeds size limit');
  const signature = Buffer.from(
    `${JSON.stringify({ keyId: options.keyId, signature: sign(null, manifest, options.privateKey).toString('base64') })}\n`,
  );
  return { manifest, signature };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      directory: { type: 'string' },
      sequence: { type: 'string' },
      expires: { type: 'string' },
      'key-id': { type: 'string' },
      'private-key': { type: 'string' },
      'public-key-hex': { type: 'string' },
    },
    strict: true,
  });
  if (
    !values.directory ||
    !values.sequence ||
    !values.expires ||
    !values['key-id'] ||
    !values['private-key'] ||
    !values['public-key-hex']
  )
    throw new Error(
      'directory, sequence, expires, key-id, private-key and public-key-hex are required',
    );
  if (!/^\d+$/.test(values.sequence) || !/^\d+$/.test(values.expires))
    throw new Error('sequence and expires must be decimal integers');
  const directory = path.resolve(values.directory);
  const source: unknown = JSON.parse(await readFile(path.join(directory, 'manifest.json'), 'utf8'));
  const release = parseCompanionManifest(source);
  const privateKey = createPrivateKey(await readFile(path.resolve(values['private-key'])));
  assertSigningKeyMatches(privateKey, values['public-key-hex']);
  const result = await createSignedUpdateMetadata({
    directory,
    release,
    sequence: Number(values.sequence),
    expiresAt: Number(values.expires),
    keyId: values['key-id'],
    privateKey,
  });
  await verifySignedUpdateMetadata({
    ...result,
    publicKeyHex: values['public-key-hex'],
    keyId: values['key-id'],
    release,
    directory,
  });
  // These version-specific files are never replaced: release assets are immutable.
  for (const [name, bytes] of [
    ['update.json', result.manifest],
    ['update.sig', result.signature],
  ] as const) {
    const destination = path.join(directory, name);
    try {
      await writeFile(destination, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error: unknown) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
      if (!(await readFile(destination)).equals(bytes))
        throw new Error(`existing ${name} differs; signed release metadata is immutable`);
    }
  }
  // Keep publishing the mutable discovery pointer separate from signing the
  // immutable version. A deployment must publish assets before its pointer.
  await writeFile(path.join(directory, 'update-ready.tmp'), 'verified\n', { mode: 0o600 });
  await rename(path.join(directory, 'update-ready.tmp'), path.join(directory, 'update-ready'));
  console.log(`Signed update metadata for ${release.companionVersion}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(
      `sign-companion-update: ${error instanceof Error ? error.message : 'signing failed'}`,
    );
    process.exitCode = 1;
  });
}
