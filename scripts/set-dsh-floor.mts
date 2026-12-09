#!/usr/bin/env node
/**
 * Move the supported DSH floor in one step.
 *
 * The floor lives in three places that must agree: the lower bound of
 * `engines.dsh` in the package manifest, the constant the engine test compares
 * it against, and every install surface that names the supported host version.
 * Release history stays untouched:
 * `adapters/dsh/package-docs/` records what a dated verification run actually saw, so only the live
 * surfaces and the changelog's `## Unreleased` section are rewritten.
 *
 * Usage:
 *   npm run set:dsh-floor -- 0.2.3-alpha.4
 *   npm run set:dsh-floor -- --installed   # read the DSH installed on this machine
 *   npm run check:dsh-floor                # verify consistency, write nothing
 *   npm run set:dsh-floor -- 0.2.3-alpha.4 --dry-run
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const MANIFEST = 'adapters/dsh/package.json';
const ENGINE_TEST = 'test/dsh-engine.test.ts';
const CHANGELOG = 'CHANGELOG.md';
const SURFACES = ['README.md', 'README.en.md', 'adapters/dsh/README.md', 'apps/site/Site.tsx'];
const APP_INSTALL = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli';
const SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;

const absolute = (relative: string): string => path.join(root, relative);
const read = (relative: string): string => readFileSync(absolute(relative), 'utf8');
const write = (relative: string, text: string): void => writeFileSync(absolute(relative), text);

function usage(message?: string): never {
  if (message) console.error(`set:dsh-floor: ${message}`);
  console.error('Usage: npm run set:dsh-floor -- <version>|--installed [--dry-run]');
  process.exit(2);
}

/** The requirement is an open lower bound: `>=<floor>`, never a ceiling. */
function floorVersion(range: unknown): string | null {
  const match = /^>=(.+)$/.exec(typeof range === 'string' ? range : '');
  return match?.[1] ?? null;
}

function engineConstant(testSource: string): string | null {
  const match = /const supportedDshFloor = '([^']+)';/.exec(testSource);
  return match?.[1] ?? null;
}

/** The DSH on this machine, using the same discovery order as the seam test. */
function installedDsh() {
  for (const candidate of [
    process.env.COSPACE_DSH_INSTALL,
    process.env.DSH_INSTALL_DIR,
    APP_INSTALL,
  ].filter((value): value is string => Boolean(value))) {
    const directory = path.resolve(candidate);
    const manifestPath = path.join(directory, 'package.json');
    if (!existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (
        typeof manifest.name === 'string' &&
        manifest.name.startsWith('@deepseek-ai/dsh') &&
        typeof manifest.version === 'string'
      ) {
        return { directory, version: manifest.version };
      }
    } catch {
      // Not a package directory; try the next candidate.
    }
  }
  return null;
}

function replaceEverywhere(
  text: string,
  before: string,
  after: string,
): { text: string; count: number } {
  const count = text.split(before).length - 1;
  return { text: text.split(before).join(after), count };
}

/** Rewrite only the `## Unreleased` section, so released history keeps its facts. */
function replaceInUnreleased(
  text: string,
  before: string,
  after: string,
): { text: string; count: number; present: boolean } {
  const start = text.indexOf('\n## Unreleased');
  if (start === -1) return { text, count: 0, present: false };
  const next = text.indexOf('\n## ', start + 1);
  const end = next === -1 ? text.length : next;
  const section = text.slice(start, end);
  const replacement = replaceEverywhere(section, before, after);
  return {
    text: text.slice(0, start) + replacement.text + text.slice(end),
    count: replacement.count,
    present: true,
  };
}

function check() {
  const current = floorVersion(JSON.parse(read(MANIFEST)).engines?.dsh);
  if (!current) {
    console.error(`${MANIFEST}: engines.dsh is not a ">=<floor>" requirement`);
    process.exit(1);
  }
  const problems = [];
  const constant = engineConstant(read(ENGINE_TEST));
  console.log(`dsh-plugin-space supports DSH >= ${current}`);
  console.log(`  ${MANIFEST.padEnd(28)} ok`);
  if (constant === current) console.log(`  ${ENGINE_TEST.padEnd(28)} ok`);
  else problems.push(`${ENGINE_TEST} names ${constant ?? 'no version'}`);

  for (const file of SURFACES) {
    if (read(file).includes(current)) console.log(`  ${file.padEnd(28)} ok`);
    else problems.push(`${file} does not name ${current}`);
  }

  const unreleased = readInUnreleasedPin(read(CHANGELOG));
  if (unreleased !== null && unreleased !== current) {
    problems.push(`${CHANGELOG} Unreleased names ${unreleased}`);
  }

  if (problems.length > 0) {
    console.error('\nThe live surfaces disagree:');
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error('\nFix with: npm run set:dsh-floor -- <version>');
    process.exit(1);
  }
  console.log('\nRun `npm run check` for the semantic assertions.');
}

function readInUnreleasedPin(text: string): string | null {
  const start = text.indexOf('\n## Unreleased');
  if (start === -1) return null;
  const next = text.indexOf('\n## ', start + 1);
  const section = text.slice(start, next === -1 ? text.length : next);
  const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(section);
  return match?.[1] ?? null;
}

function setFloor(target: string, { dryRun }: { dryRun: boolean }): void {
  const manifestText = read(MANIFEST);
  const current = floorVersion(JSON.parse(manifestText).engines?.dsh);
  if (!current)
    usage(`${MANIFEST}: engines.dsh must be ">=<floor>" (for example ">=0.2.3-alpha.2")`);

  const installed = installedDsh();
  if (target === current) {
    console.log(`dsh-plugin-space already supports DSH >= ${current}; nothing to do.`);
    if (installed && installed.version !== target) {
      console.log(
        `note: the DSH installed here is ${installed.version}; verify it before moving the floor down.`,
      );
    }
    return;
  }

  const edits: Array<[string, string]> = [];
  // 1. The manifest is rewritten by string, never re-serialised, so formatting is preserved.
  const manifestNext = replaceEverywhere(
    manifestText,
    `"dsh": ">=${current}"`,
    `"dsh": ">=${target}"`,
  );
  if (manifestNext.count !== 1)
    usage(`${MANIFEST}: expected exactly one "dsh": ">=${current}" entry`);
  edits.push([MANIFEST, manifestNext.text]);

  // 2. The engine test's constant is what the manifest is compared against.
  const testText = read(ENGINE_TEST);
  const testNext = replaceEverywhere(
    testText,
    `const supportedDshFloor = '${current}';`,
    `const supportedDshFloor = '${target}';`,
  );
  if (testNext.count !== 1)
    usage(`${ENGINE_TEST}: expected exactly one supportedDshFloor constant`);
  edits.push([ENGINE_TEST, testNext.text]);

  // 3. Every user-facing surface that names the verified host.
  const warnings = [];
  for (const file of SURFACES) {
    const next = replaceEverywhere(read(file), current, target);
    if (next.count === 0)
      warnings.push(`${file} names no DSH version; state ${target} there by hand`);
    edits.push([file, next.text]);
  }

  // 4. The unreleased changelog bullet, when it names the host version.
  const changelog = read(CHANGELOG);
  const unreleased = replaceInUnreleased(changelog, current, target);
  if (!unreleased.present)
    warnings.push(`${CHANGELOG} has no Unreleased section; record the verification there`);
  edits.push([CHANGELOG, unreleased.text]);

  for (const [file, text] of edits) {
    if (text === read(file)) continue;
    if (dryRun) console.log(`  would update ${file}`);
    else {
      write(file, text);
      console.log(`  updated ${file}`);
    }
  }

  console.log(`\ndsh-plugin-space: DSH floor ${current} -> ${target}`);
  for (const warning of warnings) console.warn(`warn: ${warning}`);
  if (installed && installed.version !== target) {
    console.warn(
      `warn: the DSH installed here is ${installed.version}; the floor now says ${target}. Verify against ${target} before releasing.`,
    );
  }
  console.log('\nnext: npm run check && npm run verify:dsh-package');
  console.log(`      then bump the plugin version and record the verification in ${CHANGELOG}.`);
}

const argv = process.argv.slice(2);
const flags = argv.filter((argument) => argument.startsWith('--'));
const positional = argv.filter((argument) => !argument.startsWith('--'));
const known = new Set(['--check', '--dry-run', '--installed']);
const unknown = flags.filter((flag) => !known.has(flag));
if (unknown.length > 0) usage(`unknown option ${unknown.join(', ')}`);

const checkOnly = flags.includes('--check');
const dryRunFlag = flags.includes('--dry-run');
const fromInstalled = flags.includes('--installed');

if (checkOnly) {
  if (positional.length > 0 || fromInstalled) usage('--check takes no version');
  check();
} else {
  if (positional.length > 1) usage('expected one version');
  let target = positional[0];
  if (fromInstalled) {
    if (target !== undefined) usage('pass a version or --installed, not both');
    const installed = installedDsh();
    if (!installed) usage('no DSH installation found; pass a version instead');
    target = installed.version;
  }
  if (target === undefined) usage('missing version');
  if (!SEMVER.test(target)) usage(`not a semantic version: ${JSON.stringify(target)}`);
  setFloor(target, { dryRun: dryRunFlag });
}
