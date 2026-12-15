import { readFile } from 'node:fs/promises';

/** Canonical bridge protocol declarations used by the Rust Native Messaging Host. */
export const COMPANION_VERSION_SOURCE = 'apps/cospace-companion/src/version.rs';

/** Read the protocol without requiring Cargo on extension or site build hosts. */
export async function readCompanionBridgeProtocol() {
  const source = await readFile(
    new URL(`../../${COMPANION_VERSION_SOURCE}`, import.meta.url),
    'utf8',
  );
  const read = (name: string): number => {
    const declarations = [
      ...source.matchAll(new RegExp(`^pub const ${name}: u32 = ([0-9]+);$`, 'gm')),
    ];
    const value = Number(declarations[0]?.[1]);
    if (declarations.length !== 1 || !Number.isInteger(value) || value < 1 || value > 0xffffffff)
      throw new Error(`${COMPANION_VERSION_SOURCE}: expected one positive u32 literal for ${name}`);
    return value;
  };
  const version = read('BRIDGE_PROTOCOL_VERSION');
  const min = read('BRIDGE_PROTOCOL_MIN_SUPPORTED');
  const max = read('BRIDGE_PROTOCOL_MAX_SUPPORTED');
  if (min > version || version > max)
    throw new Error(
      `${COMPANION_VERSION_SOURCE}: the supported range excludes the current protocol`,
    );
  return { version, min, max };
}
