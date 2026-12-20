#!/usr/bin/env node

import { readFile } from 'node:fs/promises';

const index = JSON.parse(await readFile('market/index.json', 'utf8'));
if (index === null || typeof index !== 'object' || !Array.isArray(index.plugins)) {
  throw new Error('market/index.json has an invalid structure');
}
const plugin = index.plugins.find(
  (item) => item !== null && typeof item === 'object' && item.name === 'dsh-plugin-space',
);
const expectedVersion = plugin?.versions?.at(-1)?.version;
if (typeof expectedVersion !== 'string') throw new Error('DSH market version is missing');

const urls = [
  'https://raw.githubusercontent.com/hanfang5057-byte/co-space/main/market/index.json',
  'https://cdn.jsdelivr.net/gh/hanfang5057-byte/co-space@main/market/index.json',
  'https://cospace.hakov.cn/market/index.json',
];
const purgeUrl = 'https://purge.jsdelivr.net/gh/hanfang5057-byte/co-space@main/market/index.json';
const purgeResponse = await fetch(purgeUrl, {
  redirect: 'manual',
  signal: AbortSignal.timeout(15_000),
});
if (!purgeResponse.ok) throw new Error(`jsDelivr purge returned HTTP ${purgeResponse.status}`);
console.log(`Requested jsDelivr cache purge for dsh-plugin-space@${expectedVersion}.`);

const deadline = Date.now() + 5 * 60_000;
let delay = 2_000;
for (let attempt = 1; Date.now() < deadline; attempt += 1) {
  const checks = await Promise.allSettled(
    urls.map(async (url) => {
      const response = await fetch(url, {
        cache: 'no-store',
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status !== 200) throw new Error(`${url} returned HTTP ${response.status}`);
      const remoteIndex = await response.json();
      if (
        remoteIndex === null ||
        typeof remoteIndex !== 'object' ||
        !Array.isArray(remoteIndex.plugins)
      ) {
        throw new Error(`${url} returned an invalid market index`);
      }
      const remotePlugin = remoteIndex.plugins.find(
        (item) => item !== null && typeof item === 'object' && item.name === 'dsh-plugin-space',
      );
      const actualVersion = remotePlugin?.versions?.at(-1)?.version;
      if (actualVersion !== expectedVersion) {
        throw new Error(
          `${url} lists ${String(actualVersion ?? 'no version')}, expected ${expectedVersion}`,
        );
      }
      return url;
    }),
  );
  const failures = checks.filter((check) => check.status === 'rejected');
  if (failures.length === 0) {
    console.log(`All market mirrors serve dsh-plugin-space@${expectedVersion}.`);
    process.exit(0);
  }
  console.log(
    `Mirrors are still converging (attempt ${attempt}): ${failures.map((check) => check.reason.message).join('; ')}`,
  );
  const remaining = deadline - Date.now();
  if (remaining <= 0) break;
  await new Promise((resolve) => setTimeout(resolve, Math.min(delay, remaining)));
  delay = Math.min(5_000, Math.round(delay * 1.5));
}

throw new Error(`Market mirrors did not converge to ${expectedVersion}`);
