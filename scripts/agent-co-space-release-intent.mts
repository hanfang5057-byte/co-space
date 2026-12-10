#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, nextPatchVersion } from './compare-semver.mts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const markerPath = 'release/agent-co-space-version.json';
const cargoManifestPath = 'apps/cospace-companion/Cargo.toml';
const cargoLockPath = 'apps/cospace-companion/Cargo.lock';
const packagePath = 'apps/agent-co-space/package.json';
const versionModulePath = 'apps/agent-co-space/version.ts';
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

async function packagedVersion(): Promise<string> {
  const parsed: unknown = JSON.parse(await read(packagePath));
  if (parsed === null || typeof parsed !== 'object' || !('version' in parsed)) {
    throw new Error(`${packagePath}: expected a version field`);
  }
  return validVersion(parsed.version);
}

async function plan(version: string): Promise<Edit[]> {
  const packageJson = await read(packagePath);
  const crateManifest = await read(cargoManifestPath);
  const crateLock = await read(cargoLockPath);
  return [
    [
      packagePath,
      replaceOnce(
        packageJson,
        /"version": "[^"]+"/.exec(packageJson)?.[0] ?? '',
        `"version": "${version}"`,
        packagePath,
      ),
    ],
    [
      versionModulePath,
      `// Generated from ${markerPath} by the release intent script.\nexport const AGENT_CO_SPACE_VERSION = '${version}';\n`,
    ],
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
        /name = "cospace-companion"\nversion = "[^"]+"/.exec(crateLock)?.[0] ?? '',
        `name = "cospace-companion"\nversion = "${version}"`,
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
    console.error(`MCP Companion version surfaces disagree with ${markerPath} (${version}):`);
    for (const file of problems) console.error(`  - ${file}`);
    console.error('\nRun: npm run sync:browser-companion-version');
    process.exitCode = 1;
    return;
  }
  console.log(`MCP Companion release intent: ${version}; all version surfaces agree.`);
}

async function setVersion(next: string): Promise<void> {
  validVersion(next);
  let current: string;
  let initializing = false;
  try {
    current = await marker();
  } catch (error: unknown) {
    if (!isMissingFile(error)) throw error;
    current = await packagedVersion();
    initializing = true;
  }
  if (compareVersions(next, current) < 0) {
    throw new Error(
      `refusing to move the MCP Companion release intent backwards from ${current} to ${next}`,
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
      ? `MCP Companion release intent initialized at ${next}; package surfaces synchronized.`
      : next === current
        ? `MCP Companion release intent remains ${next}; package surfaces synchronized.`
        : `MCP Companion release intent ${current} -> ${next}; package surfaces synchronized.`,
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
  console.log(`Synchronized MCP Companion version ${version}.`);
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
      'usage: node scripts/agent-co-space-release-intent.mts <check|sync|bump|set VERSION>',
    );
} catch (error: unknown) {
  console.error(
    `agent-co-space release intent: ${error instanceof Error ? error.message : 'unexpected failure'}`,
  );
  process.exitCode = 1;
}
