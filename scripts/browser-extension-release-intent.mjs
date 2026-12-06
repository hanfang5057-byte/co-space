#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions } from './compare-semver.mjs';
import { BRIDGE_PROTOCOL_VERSION } from '../apps/agent-co-space/native-host-config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const markerPath = 'release/browser-extension-version.json';
const versionModulePath = 'apps/browser-extension/version.js';
const manifestPath = 'apps/browser-extension/manifest.json';
const packagePath = 'apps/browser-extension/package.json';
const companionPackagePath = 'apps/agent-co-space/package.json';
const read = relative => readFile(path.join(root, relative), 'utf8');

function validVersion(value) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) {
    throw new Error('version must be a stable three-part numeric version such as 0.3.1');
  }
  const parts = value.split('.').map(Number);
  if (parts.some(part => part > 65535) || parts.every(part => part === 0)) {
    throw new Error('each version component must be at most 65535 and the version cannot be 0.0.0');
  }
  return value;
}

function replaceOnce(text, before, after, file) {
  const count = text.split(before).length - 1;
  if (count !== 1) throw new Error(`${file}: expected exactly one ${JSON.stringify(before)}; found ${count}`);
  return text.replace(before, after);
}

async function plan(version) {
  const manifest = await read(manifestPath);
  const packageJson = await read(packagePath);
  const companionPackageJson = await read(companionPackagePath);
  const companionName = JSON.parse(companionPackageJson).name;
  if (typeof companionName !== 'string' || !/^@[a-z0-9-]+\/[a-z0-9-]+$/.test(companionName)) {
    throw new Error(`${companionPackagePath}: expected a scoped npm package name`);
  }
  return [
    [manifestPath, replaceOnce(manifest, /"version": "[^"]+"/.exec(manifest)?.[0] ?? '', `"version": "${version}"`, manifestPath)],
    [packagePath, replaceOnce(packageJson, /"version": "[^"]+"/.exec(packageJson)?.[0] ?? '', `"version": "${version}"`, packagePath)],
    [versionModulePath, `// Generated from ${markerPath}, ${companionPackagePath}, and apps/agent-co-space/native-host-config.js.\nexport const BROWSER_EXTENSION_VERSION = '${version}';\nexport const MCP_COMPANION_PACKAGE_NAME = '${companionName}';\nexport const BRIDGE_PROTOCOL_VERSION = ${BRIDGE_PROTOCOL_VERSION};\n`],
  ];
}

async function marker() {
  const parsed = JSON.parse(await read(markerPath));
  return validVersion(parsed.version);
}

async function check() {
  const version = await marker();
  const edits = await plan(version);
  const problems = [];
  for (const [relative, expected] of edits) {
    if ((await read(relative)) !== expected) problems.push(relative);
  }
  if (problems.length) {
    console.error(`Browser extension version sources disagree with ${markerPath} (${version}):`);
    for (const file of problems) console.error(`  - ${file}`);
    console.error(`\nRun: npm run sync:browser-extension-version`);
    process.exitCode = 1;
    return;
  }
  console.log(`Browser extension release intent: ${version}; all version surfaces agree.`);
}

async function sync(version) {
  version ??= await marker();
  const edits = await plan(version);
  for (const [relative, contents] of edits) {
    if ((await read(relative)) === contents) continue;
    await writeFile(path.join(root, relative), contents);
    console.log(`Updated ${relative}`);
  }
  console.log(`Synchronized browser extension version ${version}.`);
}

async function setVersion(next) {
  validVersion(next);
  const current = await marker();
  if (compareVersions(next, current) < 0) {
    throw new Error(`refusing to move the browser extension release intent backwards from ${current} to ${next}`);
  }
  const nextMarker = `${JSON.stringify({ version: next }, null, 2)}\n`;
  const edits = await plan(next);
  await writeFile(path.join(root, markerPath), nextMarker);
  for (const [relative, contents] of edits) {
    if ((await read(relative)) === contents) continue;
    await writeFile(path.join(root, relative), contents);
  }
  console.log(next === current
    ? `Browser extension release intent remains ${next}; version surfaces synchronized.`
    : `Browser extension release intent ${current} -> ${next}; version surfaces synchronized.`);
}

function nextPatch(version) {
  const [major, minor, patch] = version.split('.').map(Number);
  if (patch < 65535) return `${major}.${minor}.${patch + 1}`;
  if (minor < 65535) return `${major}.${minor + 1}.0`;
  if (major < 65535) return `${major + 1}.0.0`;
  throw new Error('Chrome extension version space is exhausted');
}

try {
  const [command, value, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error('too many arguments');
  if (command === 'check' && value === undefined) await check();
  else if (command === 'sync' && value === undefined) await sync();
  else if (command === 'set' && value !== undefined) await setVersion(value);
  else if (command === 'bump' && value === undefined) await setVersion(nextPatch(await marker()));
  else throw new Error('usage: node scripts/browser-extension-release-intent.mjs <check|sync|bump|set VERSION>');
} catch (error) {
  console.error(`browser-extension release intent: ${error.message}`);
  process.exitCode = 1;
}
