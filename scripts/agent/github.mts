import { execFileSync } from 'node:child_process';

/** Reject malformed API responses before using them for queue changes. */
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected an API object');
  return value as Record<string, unknown>;
}
export function string(value: unknown) {
  if (typeof value !== 'string') throw new Error('Expected an API string');
  return value;
}
export function numberId(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    throw new Error('Invalid GitHub number');
  return value;
}
export function names(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('Expected labels');
  return value.map((label: unknown) => string(record(label).name));
}
export function run(binary: string, args: string[]) {
  return execFileSync(binary, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  }).trim();
}
/** Read all pages or fail before making a selection. */
export function pages(binary: string, endpoint: string, previewOnly = false) {
  const data: unknown = JSON.parse(
    run(binary, [
      'api',
      ...(previewOnly ? ['--cache', '10s'] : []),
      '--paginate',
      '--slurp',
      'repos/{owner}/{repo}/' + endpoint + (endpoint.includes('?') ? '&' : '?') + 'per_page=100',
    ]),
  );
  if (!Array.isArray(data) || !data.every(Array.isArray)) throw new Error('Invalid page list');
  return data.flat().map(record);
}
