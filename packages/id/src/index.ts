const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Create a compact, cryptographically random CoSpace identifier. */
export function createId(): string {
  const cryptoProvider = globalThis.crypto;
  if (!cryptoProvider?.getRandomValues)
    throw new Error('A secure random ID provider is unavailable');

  const characters: string[] = [];
  const bytes = new Uint8Array(32);
  while (characters.length < 16) {
    cryptoProvider.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= 248) continue;
      characters.push(alphabet[byte % alphabet.length]!);
      if (characters.length === 16) break;
    }
  }
  return characters.join('');
}

/** Accept new compact IDs and UUIDs already persisted by earlier versions. */
export function isCoSpaceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (/^[0-9A-Za-z]{16}$/.test(value) ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
  );
}
