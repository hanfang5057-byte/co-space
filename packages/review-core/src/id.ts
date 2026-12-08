const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** Create the compact CoSpace identifier format for kernel-owned resources. */
export function createReviewId(): string {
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
