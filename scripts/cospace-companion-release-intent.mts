#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, nextPatchVersion } from './compare-semver.mts';

import {
  renderMcpContractArtifacts,
  MCP_CONTRACT_RELATIVE_PATH,
  MCP_RUST_CONSTANTS_RELATIVE_PATH,
} from './generate-mcp-contract.mts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const markerPath = 'release/cospace-companion-version.json';
const cargoManifestPath = 'apps/cospace-companion/Cargo.toml';
const cargoLockPath = 'apps/cospace-companion/Cargo.lock';
const read = (relative: string): Promise<string> => readFile(path.join(root, relative), 'utf8');
type Edit = [relative: string, contents: string];

function validVersion(value: unknown): string {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) {
    throw new Error('version must be a stable three-part numeric version such as 0.3.1');
  }
  return value;
}

function replaceOnce(text: string, before: string, after: string, file: string): string {
  const count = text.split(before).length - 1;
  if (count !== 1)
    throw new Error(`${file}: expected exactly one ${JSON.stringify(before)}; found ${count}`);
  return text.replace(before, after);
}

async function marker() {
  const parsed = JSON.parse(await read(markerPath));
  return validVersion(parsed.version);
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

async function cargoVersion(): Promise<string> {
  const manifest = await read(cargoManifestPath);
  return validVersion(/^version\s*=\s*"([^"]+)"/m.exec(manifest)?.[1]);
}

async function plan(version: string): Promise<Edit[]> {
  const rendered = await renderMcpContractArtifacts(version);
  const crateManifest = await read(cargoManifestPath);
  const crateLock = await read(cargoLockPath);
  const lockEntry = /name = "cospace-companion"\r?\nversion = "[^"]+"/.exec(crateLock)?.[0] ?? '';
  const lockNewline = lockEntry.includes('\r\n') ? '\r\n' : '\n';
  return [
    [MCP_CONTRACT_RELATIVE_PATH, rendered.contractText],
    [MCP_RUST_CONSTANTS_RELATIVE_PATH, rendered.rustText],
    // The crate version is the Companion's user-visible version, so it follows
    // the marker too; `check:companion-skill` compares the two.
    [
      cargoManifestPath,
      replaceOnce(
        crateManifest,
        /^version = "[^"]+"/m.exec(crateManifest)?.[0] ?? '',
        `version = "${version}"`,
        cargoManifestPath,
      ),
    ],
    [
      cargoLockPath,
      replaceOnce(
        crateLock,
        lockEntry,
        `name = "cospace-companion"${lockNewline}version = "${version}"`,
        cargoLockPath,
      ),
    ],
  ];
}

async function check() {
  const version = await marker();
  const problems = [];
  for (const [relative, expected] of await plan(version)) {
    if ((await read(relative)) !== expected) problems.push(relative);
  }
  if (problems.length) {
    console.error(`Companion version surfaces disagree with ${markerPath} (${version}):`);
    for (const file of problems) console.error(`  - ${file}`);
    console.error('\nRun: npm run sync:browser-companion-version');
    process.exitCode = 1;
    return;
  }
  console.log(`Companion release intent: ${version}; all version surfaces agree.`);
}

async function setVersion(next: string): Promise<void> {
  validVersion(next);
  let current: string;
  let initializing = false;
  try {
    current = await marker();
  } catch (error: unknown) {
    if (!isMissingFile(error)) throw error;
    current = await cargoVersion();
    initializing = true;
  }
  if (compareVersions(next, current) < 0) {
    throw new Error(
      `refusing to move the Companion release intent backwards from ${current} to ${next}`,
    );
  }
  const nextMarker = `${JSON.stringify({ version: next }, null, 2)}\n`;
  const edits = await plan(next);
  await writeFile(path.join(root, markerPath), nextMarker);
  for (const [relative, contents] of edits) {
    if ((await read(relative)) !== contents) await writeFile(path.join(root, relative), contents);
  }
  console.log(
    initializing
      ? `Companion release intent initialized at ${next}; version surfaces synchronized.`
      : next === current
        ? `Companion release intent remains ${next}; version surfaces synchronized.`
        : `Companion release intent ${current} -> ${next}; version surfaces synchronized.`,
  );
}

async function sync() {
  const version = await marker();
  for (const [relative, contents] of await plan(version)) {
    if ((await read(relative)) !== contents) {
      await writeFile(path.join(root, relative), contents);
      console.log(`Updated ${relative}`);
    }
  }
  console.log(`Synchronized Companion version ${version}.`);
}

try {
  const [command, value, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error('too many arguments');
  if (command === 'check' && value === undefined) await check();
  else if (command === 'sync' && value === undefined) await sync();
  else if (command === 'set' && value !== undefined) await setVersion(value);
  else if (command === 'bump' && value === undefined)
    await setVersion(nextPatchVersion(await marker()));
  else
    throw new Error(
      'usage: node scripts/cospace-companion-release-intent.mts <check|sync|bump|set VERSION>',
    );
} catch (error: unknown) {
  console.error(
    `cospace-companion release intent: ${error instanceof Error ? error.message : 'unexpected failure'}`,
  );
  process.exitCode = 1;
}
