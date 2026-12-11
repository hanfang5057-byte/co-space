/** Verify signed update metadata against the exact site release assets. */
import { createPublicKey, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  parseCompanionManifest,
  readCompanionArchiveBinary,
  sha256Hex,
  type CompanionManifest,
} from './build-companion-assets.mts';

const maxMetadata = 256 * 1024;
const maxAsset = 128 * 1024 * 1024;
const prefix = Buffer.from('302a300506032b6570032100', 'hex');

function object(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label} must be an object`);
  const entries = Object.keys(value);
  if (entries.length !== keys.length || entries.some((key) => !keys.includes(key)))
    throw new Error(`${label} contains unexpected fields`);
  return Object.fromEntries(Object.entries(value));
}

/** Reject a forged, expired or asset-mismatched update before exposing it on the site. */
export async function verifySignedUpdateMetadata(options: {
  manifest: Uint8Array;
  signature: Uint8Array;
  publicKeyHex: string;
  keyId: string;
  release: CompanionManifest;
  directory: string;
  nowSeconds?: number;
}): Promise<void> {
  if (
    options.manifest.length === 0 ||
    options.manifest.length > maxMetadata ||
    options.signature.length === 0 ||
    options.signature.length > 4096
  )
    throw new Error('invalid signed metadata size');
  if (
    !/^[0-9a-f]{64}$/.test(options.publicKeyHex) ||
    !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(options.keyId)
  )
    throw new Error('invalid update trust configuration');
  const signature: unknown = JSON.parse(Buffer.from(options.signature).toString('utf8'));
  const envelope = object(signature, ['keyId', 'signature'], 'signature');
  if (envelope.keyId !== options.keyId || typeof envelope.signature !== 'string')
    throw new Error('untrusted update signature');
  const bytes = Buffer.from(envelope.signature, 'base64');
  if (bytes.length !== 64 || bytes.toString('base64') !== envelope.signature)
    throw new Error('invalid signature encoding');
  const publicKey = createPublicKey({
    key: Buffer.concat([prefix, Buffer.from(options.publicKeyHex, 'hex')]),
    format: 'der',
    type: 'spki',
  });
  if (!verify(null, options.manifest, publicKey, bytes))
    throw new Error('invalid update signature');
  const value: unknown = JSON.parse(Buffer.from(options.manifest).toString('utf8'));
  const signed = object(
    value,
    [
      'schemaVersion',
      'sequence',
      'version',
      'expiresAt',
      'bridgeProtocol',
      'managementProtocol',
      'assets',
    ],
    'update manifest',
  );
  if (
    signed.schemaVersion !== 1 ||
    typeof signed.sequence !== 'number' ||
    !Number.isSafeInteger(signed.sequence) ||
    signed.sequence <= 0 ||
    typeof signed.expiresAt !== 'number' ||
    !Number.isSafeInteger(signed.expiresAt) ||
    signed.expiresAt <= (options.nowSeconds ?? Math.floor(Date.now() / 1000))
  )
    throw new Error('invalid sequence or expired update metadata');
  const bridge = object(signed.bridgeProtocol, ['min', 'max'], 'bridge protocol');
  const management = object(signed.managementProtocol, ['min', 'max'], 'management protocol');
  if (management.min !== 1 || management.max !== 1)
    throw new Error('unsupported management protocol');
  if (!Array.isArray(signed.assets) || signed.assets.length === 0 || signed.assets.length > 5)
    throw new Error('invalid update assets');
  const assets = signed.assets.map((entry) =>
    object(
      entry,
      ['os', 'arch', 'format', 'file', 'sha256', 'size', 'binary', 'unpackedSize'],
      'update asset',
    ),
  );
  const parsed = parseCompanionManifest({
    schemaVersion: 1,
    companionVersion: signed.version,
    bridgeProtocol: bridge,
    skills: options.release.skills,
    assets,
  });
  const expected = parseCompanionManifest(options.release);
  if (JSON.stringify(parsed) !== JSON.stringify(expected))
    throw new Error('signed metadata differs from release manifest');
  for (const [index, asset] of parsed.assets.entries()) {
    const signedAsset = assets[index];
    if (asset.file !== `cospace-companion-${asset.os}-${asset.arch}.${asset.format}`)
      throw new Error('unexpected update archive filename');
    if (
      !signedAsset ||
      typeof signedAsset.unpackedSize !== 'number' ||
      !Number.isSafeInteger(signedAsset.unpackedSize) ||
      signedAsset.unpackedSize <= 0 ||
      signedAsset.unpackedSize > maxAsset ||
      asset.size > maxAsset
    )
      throw new Error('invalid signed asset size');
    const archive = await readFile(path.join(options.directory, asset.file));
    if (
      archive.length !== asset.size ||
      sha256Hex(archive) !== asset.sha256 ||
      readCompanionArchiveBinary(archive, asset).length !== signedAsset.unpackedSize
    )
      throw new Error('release archive differs from signed metadata');
  }
}
