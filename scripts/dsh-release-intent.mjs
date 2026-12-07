#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, parseVersion } from './compare-semver.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const markerPath = 'release/npm-version.json';
const packagePath = 'adapters/dsh/package.json';
const adapterPath = 'adapters/dsh/adapter.json';
const lockPath = 'package-lock.json';
const read = relative => readFile(path.join(root, relative), 'utf8');

function validVersion(value) {
  parseVersion(value);
  return value;
}

async function plan(version) {
  const [packageJson, adapterJson, lockJson] = await Promise.all([
    read(packagePath), read(adapterPath), read(lockPath),
  ]);
  const pkg = JSON.parse(packageJson);
  const adapter = JSON.parse(adapterJson);
  const lock = JSON.parse(lockJson);
  if (pkg.name !== 'dsh-plugin-space' || adapter.id !== 'dsh') {
    throw new Error(`${packagePath} and ${adapterPath} must identify the DSH plugin`);
  }
  if (lock.packages?.['adapters/dsh']?.name !== pkg.name) {
    throw new Error(`${lockPath}: missing workspace entry for ${packagePath}`);
  }
  pkg.version = version;
  adapter.version = version;
  lock.packages['adapters/dsh'].version = version;
  return [
    [markerPath, `${JSON.stringify({ version }, null, 2)}\n`],
    [packagePath, `${JSON.stringify(pkg, null, 2)}\n`],
    [adapterPath, `${JSON.stringify(adapter, null, 2)}\n`],
    [lockPath, `${JSON.stringify(lock, null, 2)}\n`],
  ];
}

async function currentVersion() {
  const marker = JSON.parse(await read(markerPath));
  return validVersion(marker.version);
}

async function check() {
  const version = await currentVersion();
  const problems = [];
  for (const [relative, expected] of await plan(version)) {
    if ((await read(relative)) !== expected) problems.push(relative);
  }
  if (problems.length) {
    console.error(`DSH version surfaces disagree with ${markerPath} (${version}):`);
    for (const file of problems) console.error(`  - ${file}`);
    console.error('\nRun: npm run sync:dsh-plugin-version');
    process.exitCode = 1;
    return;
  }
  console.log(`DSH release intent: ${version}; all version surfaces agree.`);
}

async function sync(version) {
  version ??= await currentVersion();
  for (const [relative, contents] of await plan(version)) {
    if ((await read(relative)) === contents) continue;
    await writeFile(path.join(root, relative), contents);
    console.log(`Updated ${relative}`);
  }
  console.log(`Synchronized DSH release version ${version}.`);
}

async function setVersion(next) {
  validVersion(next);
  const current = await currentVersion();
  if (compareVersions(next, current) < 0) {
    throw new Error(`refusing to move the DSH release intent backwards from ${current} to ${next}`);
  }
  await sync(next);
}

try {
  const [command, value, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error('too many arguments');
  if (command === 'check' && value === undefined) await check();
  else if (command === 'sync' && value === undefined) await sync();
  else if (command === 'set' && value !== undefined) await setVersion(value);
  else throw new Error('usage: node scripts/dsh-release-intent.mjs <check|sync|set VERSION>');
} catch (error) {
  console.error(`DSH release intent: ${error.message}`);
  process.exitCode = 1;
}
