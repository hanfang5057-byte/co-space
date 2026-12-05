import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const layoutPath = 'packages/review-core/src/data-layout.js';
const protocolPath = 'packages/local-runtime/src/paths.js';

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function version(source, expression, label) {
  const match = source.match(expression);
  assert.ok(match, `Could not read ${label} from its source file`);
  return Number(match[1]);
}

export function validateProtocolLayoutVersions({ baseLayout, baseProtocol, currentLayout, currentProtocol }) {
  assert.ok(currentLayout >= baseLayout, 'DATA_LAYOUT_VERSION must not decrease');
  assert.ok(currentProtocol >= baseProtocol, 'LOCAL_PROTOCOL_VERSION must not decrease');
  if (currentLayout > baseLayout) {
    assert.ok(currentProtocol > baseProtocol, 'Increasing DATA_LAYOUT_VERSION requires increasing LOCAL_PROTOCOL_VERSION in the same change');
  }
}

async function main() {
  const base = process.env.COSPACE_PROTOCOL_BASE_SHA
    || (process.env.GITHUB_EVENT_NAME === 'pull_request' ? git('rev-parse', 'HEAD^1')
      : process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_EVENT_BEFORE && !/^0+$/.test(process.env.GITHUB_EVENT_BEFORE)
        ? process.env.GITHUB_EVENT_BEFORE
        : git('rev-parse', 'HEAD^'));
  const baseLayoutSource = git('show', `${base}:${layoutPath}`);
  const baseProtocolSource = git('show', `${base}:${protocolPath}`);
  const currentLayoutSource = await readFile(path.join(root, layoutPath), 'utf8');
  const currentProtocolSource = await readFile(path.join(root, protocolPath), 'utf8');

  validateProtocolLayoutVersions({
    baseLayout: version(baseLayoutSource, /export const DATA_LAYOUT_VERSION\s*=\s*(\d+)/, 'base data layout version'),
    baseProtocol: version(baseProtocolSource, /export const LOCAL_PROTOCOL_VERSION\s*=\s*(\d+)/, 'base protocol version'),
    currentLayout: version(currentLayoutSource, /export const DATA_LAYOUT_VERSION\s*=\s*(\d+)/, 'data layout version'),
    currentProtocol: version(currentProtocolSource, /export const LOCAL_PROTOCOL_VERSION\s*=\s*(\d+)/, 'protocol version'),
  });

  console.log(`Protocol/layout versions are monotonic and coupled (base ${base}).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
