import { spawn, spawnSync } from 'node:child_process';
import { existsSync, watch, type FSWatcher, type Stats } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cospaceReviewSkill } from '../packages/agent-contract/src/index.ts';
import { syncInstalledSkills } from './dev-skill.mts';

const root = path.resolve(import.meta.dirname, '..');
const WATCH_PREFIXES = ['packages', 'adapters/dsh', 'assets'];
const IGNORED_SEGMENTS = new Set(['node_modules', 'dist', '.git']);
const GENERATED_FILES = new Set(['adapters/dsh/client.js']);
const SOURCE_EXTENSIONS =
  /\.(?:rs|toml|js|mjs|cjs|jsx|mts|cts|ts|tsx|css|json|yml|yaml|md|svg|png|webp|jpe?g)$/i;
const BUILD_STEPS = [
  'scripts/build-client.mts',
  'scripts/build-dsh.mts',
  'scripts/build-market.mts',
];
const BUILD_STAMP = /\d+\.\d+\.\d+\+local\.[0-9A-Z]+/;
const DEBOUNCE_MS = 120;
/** The profile bundle this workspace stages into `adapters/dsh/dist`. */
const PLUGIN_PACKAGE = 'dsh-plugin-space';
/** The staged package a debug install links into a DSH profile. */
const LOCAL_BUILD_DIR = path.join(root, 'adapters/dsh/dist');
/** DSH Desktop's packaged CLI, tried when `--install` runs outside a profile shell. */
const APP_INSTALL = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli';
const USAGE = `[dev:dsh] usage: npm run dev:dsh -- [--profile <name>] [--install]
  --profile <name>  DSH profile to check; defaults to DSH_PROFILE_DIR/DSH_PROFILE,
                    then every profile under $DSH_HOME/profiles
  --install         install adapters/dsh/dist into the resolved profile when DSH does not load it`;

/**
 * Whether a path relative to the repository root can change the packaged DSH plugin.
 * Generated output stays out so a rebuild never triggers the watcher again.
 */
export function shouldRebuild(relativePath: string): boolean {
  const normalized = relativePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (normalized === '' || normalized.endsWith('/')) return false;
  if (normalized.split('/').some((segment: string) => IGNORED_SEGMENTS.has(segment))) return false;
  if (GENERATED_FILES.has(normalized)) return false;
  if (!SOURCE_EXTENSIONS.test(normalized)) return false;
  return WATCH_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
}

/** Options the watcher accepts on the command line. */
export interface DevOptions {
  /** Profile named with `--profile`; omitted to infer it from the environment or a scan. */
  profile?: string;
  /** Whether `--install` may install the staged build into the resolved profile. */
  install: boolean;
}

/** One parsed command line for the watcher. */
export type DevCommand =
  { kind: 'run'; options: DevOptions } | { kind: 'help' } | { kind: 'error'; message: string };

/** Parse the watcher's own arguments; every other convention stays npm's. */
export function parseDevOptions(argv: readonly string[]): DevCommand {
  const options: DevOptions = { install: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined) continue;
    if (argument === '--help' || argument === '-h') return { kind: 'help' };
    if (argument === '--install') {
      options.install = true;
      continue;
    }
    const separate = argument === '--profile';
    if (!separate && !argument.startsWith('--profile=')) {
      return { kind: 'error', message: `unknown argument ${JSON.stringify(argument)}` };
    }
    if (options.profile !== undefined) {
      return { kind: 'error', message: '--profile may be given only once' };
    }
    const value = separate ? argv[index + 1] : argument.slice('--profile='.length);
    if (value === undefined || value === '') {
      return { kind: 'error', message: '--profile needs a profile name' };
    }
    if (separate) index += 1;
    if (!isProfileName(value)) {
      return { kind: 'error', message: `invalid profile name ${JSON.stringify(value)}` };
    }
    options.profile = value;
  }
  return { kind: 'run', options };
}

/** Whether DSH can use this value as a profile name, as the host validates it. */
function isProfileName(value: string): boolean {
  return (
    value !== '' &&
    !value.startsWith('-') &&
    !value.includes('/') &&
    !value.includes('\\') &&
    value !== '.' &&
    value !== '..' &&
    value !== 'node_modules'
  );
}

/** One DSH profile directory a debug install can target. */
export interface ProfileTarget {
  /** Profile name, normally its directory name under `$DSH_HOME/profiles`. */
  name: string;
  /** Absolute directory holding the profile manifest and `node_modules`. */
  directory: string;
}

/** Environment values that decide which DSH profile the watcher checks. */
export interface ProfileEnvironment {
  /** Directory exported by a profile-launched Harness (`DSH_PROFILE_DIR`). */
  profileDirectory?: string;
  /** Name exported by a profile-launched Harness (`DSH_PROFILE`). */
  profileName?: string;
  /** Overridden Harness home (`DSH_HOME`); defaults to `~/.dsh`. */
  home?: string;
  /** The current user's home directory. */
  userHome: string;
}

/** Where the selected profiles came from, so diagnostics can explain the choice. */
export type ProfileSource = 'argument' | 'environment-directory' | 'environment-name' | 'home';

/** The profiles one run checks, and how they were selected. */
export interface ProfileSelection {
  /** Profiles to inspect, in display order. */
  targets: readonly ProfileTarget[];
  /** The rule that produced {@link targets}. */
  source: ProfileSource;
  /** Harness home the selection used. */
  home: string;
}

/** Resolve which DSH profiles to inspect, preferring an explicit choice over a scan. */
export async function resolveProfileTargets(
  profile: string | undefined,
  environment: ProfileEnvironment,
  discover: (home: string) => Promise<readonly ProfileTarget[]> = discoverProfiles,
): Promise<ProfileSelection> {
  const home = environment.home ?? path.join(environment.userHome, '.dsh');
  if (profile !== undefined) {
    const mounted = environment.profileDirectory;
    if (mounted !== undefined && path.basename(path.resolve(mounted)) === profile) {
      return {
        targets: [{ name: profile, directory: path.resolve(mounted) }],
        source: 'argument',
        home,
      };
    }
    return {
      targets: [{ name: profile, directory: path.join(home, 'profiles', profile) }],
      source: 'argument',
      home,
    };
  }
  if (environment.profileDirectory !== undefined) {
    const directory = path.resolve(environment.profileDirectory);
    return {
      targets: [{ name: path.basename(directory), directory }],
      source: 'environment-directory',
      home,
    };
  }
  if (environment.profileName !== undefined) {
    return {
      targets: [
        {
          name: environment.profileName,
          directory: path.join(home, 'profiles', environment.profileName),
        },
      ],
      source: 'environment-name',
      home,
    };
  }
  return { targets: await discover(home), source: 'home', home };
}

/** List initialized profiles under `$DSH_HOME/profiles`, excluding the shared dependency tree. */
async function discoverProfiles(home: string): Promise<readonly ProfileTarget[]> {
  const profilesRoot = path.join(home, 'profiles');
  let entries;
  try {
    entries = await readdir(profilesRoot, { withFileTypes: true });
  } catch (error: unknown) {
    if (isErrorWithCode(error, 'ENOENT')) return [];
    throw error;
  }
  const targets: ProfileTarget[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'node_modules') continue;
    const directory = path.join(profilesRoot, entry.name);
    if (!existsSync(path.join(directory, 'package.json'))) continue;
    targets.push({ name: entry.name, directory });
  }
  return targets.toSorted((left, right) => left.name.localeCompare(right.name));
}

/** The profile manifest fields a debug install depends on. */
export interface ProfileManifestFacts {
  /** `dsh.profile.bundles`, the ordered patch layers the host composes. */
  bundles: readonly string[];
  /** Dependency names the profile declares. */
  dependencies: readonly string[];
}

/** Read the fields this script judges from one parsed profile manifest. */
export function readProfileManifestFacts(value: unknown): ProfileManifestFacts | null {
  if (!isRecord(value) || !isRecord(value.dsh) || !isRecord(value.dsh.profile)) return null;
  const bundles = value.dsh.profile.bundles;
  if (!Array.isArray(bundles)) return null;
  const names: string[] = [];
  for (const bundle of bundles) {
    if (typeof bundle !== 'string') return null;
    names.push(bundle);
  }
  return {
    bundles: names,
    dependencies: isRecord(value.dependencies) ? Object.keys(value.dependencies) : [],
  };
}

/** What one profile on disk says about the local debug build. */
export interface LocalPluginEvidence {
  /** Parsed profile manifest; null when package.json is absent or not a profile manifest. */
  manifest: ProfileManifestFacts | null;
  /** Real path `node_modules/dsh-plugin-space` resolves to; null when it is not installed. */
  linkedDirectory: string | null;
  /** Real path of this workspace's staged package, the link target of a debug install. */
  localBuildDirectory: string;
}

/** Why the host does not compose this workspace's build. */
export type LocalPluginGap =
  'missing-manifest' | 'missing-bundle-entry' | 'missing-link' | 'foreign-link';

/** Whether one DSH profile loads this workspace's build. */
export interface LocalPluginStatus {
  /** Whether the host composes the local build as a profile layer. */
  installed: boolean;
  /** Every gap that keeps the build out of the host; empty when installed. */
  gaps: readonly LocalPluginGap[];
}

/** Judge whether a profile loads this workspace's build of the plugin. */
export function evaluateLocalPlugin(evidence: LocalPluginEvidence): LocalPluginStatus {
  const gaps: LocalPluginGap[] = [];
  if (evidence.manifest === null) gaps.push('missing-manifest');
  else if (!evidence.manifest.bundles.includes(PLUGIN_PACKAGE)) gaps.push('missing-bundle-entry');
  if (evidence.linkedDirectory === null) gaps.push('missing-link');
  else if (path.resolve(evidence.linkedDirectory) !== path.resolve(evidence.localBuildDirectory)) {
    gaps.push('foreign-link');
  }
  return { installed: gaps.length === 0, gaps };
}

/** Read one profile's manifest and plugin link without following anything but the link itself. */
async function readProfileEvidence(
  target: ProfileTarget,
  localBuildDirectory: string,
): Promise<LocalPluginEvidence> {
  let manifest: ProfileManifestFacts | null = null;
  try {
    const parsed: unknown = JSON.parse(
      await readFile(path.join(target.directory, 'package.json'), 'utf8'),
    );
    manifest = readProfileManifestFacts(parsed);
  } catch {
    manifest = null;
  }
  const linkedDirectory = await realPathOrNull(
    path.join(target.directory, 'node_modules', PLUGIN_PACKAGE),
  );
  return { manifest, linkedDirectory, localBuildDirectory };
}

/** One profile's evidence and verdict, ready to report. */
export interface ProfileInspection {
  target: ProfileTarget;
  evidence: LocalPluginEvidence;
  status: LocalPluginStatus;
}

/** Read every selected profile once. */
async function inspectProfiles(
  targets: readonly ProfileTarget[],
  localBuildDirectory: string,
): Promise<readonly ProfileInspection[]> {
  const inspections: ProfileInspection[] = [];
  for (const target of targets) {
    const evidence = await readProfileEvidence(target, localBuildDirectory);
    inspections.push({ target, evidence, status: evaluateLocalPlugin(evidence) });
  }
  return inspections;
}

/** The one-line fix for a gap. */
function gapSentence(gap: LocalPluginGap, evidence: LocalPluginEvidence): string {
  switch (gap) {
    case 'missing-manifest':
      return 'package.json is missing or is not a DSH profile manifest';
    case 'missing-bundle-entry':
      return `dsh.profile.bundles does not list "${PLUGIN_PACKAGE}"`;
    case 'missing-link':
      return `node_modules/${PLUGIN_PACKAGE} is not installed`;
    case 'foreign-link':
      return `node_modules/${PLUGIN_PACKAGE} resolves to ${evidence.linkedDirectory ?? 'another directory'}, not this build`;
  }
}

/** Whether a profile has any trace of the plugin, so it is worth naming in the fix. */
function mentionsPlugin(evidence: LocalPluginEvidence): boolean {
  return (
    evidence.linkedDirectory !== null ||
    evidence.manifest?.bundles.includes(PLUGIN_PACKAGE) === true ||
    evidence.manifest?.dependencies.includes(PLUGIN_PACKAGE) === true
  );
}

/** Quote a path for a shell snippet only when it needs it. */
function quoteArgument(value: string): string {
  return /[\s"'\\]/.test(value) ? `"${value.replaceAll('"', '\\"')}"` : value;
}

/** The manual install command for one profile. */
export function installCommand(profileName: string, directory: string): string {
  return `dsh plugin --profile ${profileName} add ${quoteArgument(directory)}`;
}

/** Print whether (and where) the DSH host loads this build, with the fix when it does not. */
function reportLocalPluginSelection(
  selection: ProfileSelection,
  inspections: readonly ProfileInspection[],
  localBuildDirectory: string,
  justInstalled: boolean,
): void {
  if (inspections.length === 0) {
    console.warn(`[dev:dsh] found no DSH profile under ${path.join(selection.home, 'profiles')}.`);
    console.warn(
      `[dev:dsh] install this build into the profile you boot: ${installCommand('<profile>', localBuildDirectory)}`,
    );
    return;
  }
  const installed = inspections.filter((inspection) => inspection.status.installed);
  if (installed.length > 0) {
    const names = installed.map((inspection) => `"${inspection.target.name}"`).join(', ');
    console.log(
      `[dev:dsh] DSH profile ${names} loads this build (${PLUGIN_PACKAGE} -> ${localBuildDirectory}); ${
        justInstalled ? 'restart DSH to load it' : 'reload CoSpace after a rebuild'
      }.`,
    );
    return;
  }
  const relevant = inspections.filter((inspection) => mentionsPlugin(inspection.evidence));
  const detailed = relevant.length > 0 ? relevant : inspections;
  console.warn(
    `[dev:dsh] no DSH profile loads this build (${PLUGIN_PACKAGE} -> ${localBuildDirectory}).`,
  );
  for (const inspection of detailed) {
    const gaps = inspection.status.gaps
      .map((gap) => gapSentence(gap, inspection.evidence))
      .join('; ');
    console.warn(`[dev:dsh]   ${inspection.target.name}: ${gaps}`);
  }
  const only = detailed.length === 1 ? detailed[0]?.target.name : undefined;
  if (only !== undefined) {
    console.warn(`[dev:dsh] install it with: ${installCommand(only, localBuildDirectory)}`);
  } else {
    const names = detailed.map((inspection) => inspection.target.name).join(', ');
    console.warn(
      `[dev:dsh] install it into the profile you boot: ${installCommand('<name>', localBuildDirectory)}`,
    );
    console.warn(`[dev:dsh]   profiles checked: ${names}`);
  }
  console.warn(`[dev:dsh] or in DSH: Plugins → Add plugin → ${localBuildDirectory}`);
  console.warn(
    '[dev:dsh] rebuilds keep running; DSH keeps serving the copy it has until this build is installed.',
  );
}

/** How this script reaches the dsh CLI for `--install`. */
interface DshCommandLine {
  /** Executable to spawn. */
  command: string;
  /** Arguments before the command's own arguments. */
  args: readonly string[];
}

/**
 * Find the dsh CLI: an explicit override, the selected installation, the installation the
 * target profile resolves, Desktop's copy, then PATH.
 */
async function resolveDshCommandLine(profileDirectory?: string): Promise<DshCommandLine | null> {
  const explicit = optionalEnv('COSPACE_DSH_BIN');
  if (explicit !== undefined) {
    const entry = path.resolve(explicit);
    if (await isRegularFile(entry)) {
      // A JavaScript entry point (the cli's lib/bin.js) runs through this Node; anything
      // else is treated as an executable command, so a wrapper or shim still works.
      return /\.[cm]?js$/i.test(entry)
        ? { command: process.execPath, args: [entry] }
        : { command: entry, args: [] };
    }
  }
  for (const directory of [
    optionalEnv('COSPACE_DSH_INSTALL'),
    optionalEnv('DSH_INSTALL_DIR'),
    APP_INSTALL,
  ]) {
    if (directory === undefined) continue;
    const fromInstall = await dshCommandLineFromPackage(path.resolve(directory));
    if (fromInstall !== null) return fromInstall;
  }
  // A profile-launched host resolves @deepseek-ai/dsh from the same anchors; reuse that
  // resolution so a source checkout works without PATH or DSH_INSTALL_DIR configured.
  if (profileDirectory !== undefined) {
    const fromProfile = await dshCommandLineFromProfile(profileDirectory);
    if (fromProfile !== null) return fromProfile;
  }
  return commandSucceeds('dsh', ['--version']) ? { command: 'dsh', args: [] } : null;
}

/** Read `<package>/package.json`'s `bin.dsh` when the directory really is a dsh installation. */
async function dshCommandLineFromPackage(directory: string): Promise<DshCommandLine | null> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
  if (
    !isRecord(manifest) ||
    typeof manifest.name !== 'string' ||
    !manifest.name.startsWith('@deepseek-ai/dsh')
  ) {
    return null;
  }
  const bin = manifest.bin;
  const relative =
    typeof bin === 'string' ? bin : isRecord(bin) && typeof bin.dsh === 'string' ? bin.dsh : null;
  if (relative === null) return null;
  const entry = path.join(directory, relative);
  return (await isRegularFile(entry)) ? { command: process.execPath, args: [entry] } : null;
}

/** Resolve the dsh installation the way the target profile's host would. */
async function dshCommandLineFromProfile(profileDirectory: string): Promise<DshCommandLine | null> {
  try {
    const requireFromProfile = createRequire(path.join(profileDirectory, 'package.json'));
    const manifestPath = requireFromProfile.resolve('@deepseek-ai/dsh/package.json');
    return await dshCommandLineFromPackage(path.dirname(manifestPath));
  } catch {
    return null;
  }
}

/** Run the dsh CLI in the profile directory and report whether it exited successfully. */
function runDshCli(cli: DshCommandLine, args: readonly string[], cwd: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (succeeded: boolean) => {
      if (settled) return;
      settled = true;
      resolve(succeeded);
    };
    const child = spawn(cli.command, [...cli.args, ...args], {
      cwd,
      env: process.env,
      stdio: 'inherit',
    });
    child.once('error', (error: Error) => {
      console.error(`[dev:dsh] ${cli.command} failed to start: ${error.message}`);
      finish(false);
    });
    child.once('close', (code) => finish(code === 0));
  });
}

/** Choose the one profile `--install` may modify, preferring a profile already linked to this build. */
export function chooseInstallTarget(
  inspections: readonly ProfileInspection[],
): { chosen: ProfileInspection } | { ambiguous: readonly ProfileInspection[] } | null {
  const missing = inspections.filter((inspection) => !inspection.status.installed);
  if (missing.length === 0) return null;
  const linkedHere = missing.filter(
    (inspection) =>
      inspection.evidence.linkedDirectory !== null &&
      path.resolve(inspection.evidence.linkedDirectory) ===
        path.resolve(inspection.evidence.localBuildDirectory),
  );
  const traced = missing.filter((inspection) => mentionsPlugin(inspection.evidence));
  const pool = linkedHere.length > 0 ? linkedHere : traced.length > 0 ? traced : missing;
  // dsh plugin manages every profile except Desktop's, which only the app may change.
  const eligible = pool.filter((inspection) => inspection.target.name !== 'desktop');
  const candidates = eligible.length > 0 ? eligible : pool;
  if (candidates.length === 1) {
    const chosen = candidates[0];
    return chosen === undefined ? null : { chosen };
  }
  return { ambiguous: candidates };
}

/** Install the staged build into the profile `--install` chose, falling back to a direct link. */
async function installLocalBuild(inspection: ProfileInspection): Promise<void> {
  const profile = inspection.target.name;
  const directory = inspection.evidence.localBuildDirectory;
  if (profile === 'desktop') {
    console.warn(
      '[dev:dsh] DSH Desktop manages its own profile; add the local directory in Plugins → Add plugin instead.',
    );
    console.warn(`[dev:dsh]   ${directory}`);
    return;
  }
  const cli = await resolveDshCommandLine(inspection.target.directory);
  if (cli !== null) {
    console.log(`[dev:dsh] installing ${directory} into DSH profile "${profile}" ...`);
    const cwd = existsSync(inspection.target.directory) ? inspection.target.directory : root;
    if (await runDshCli(cli, ['plugin', '--profile', profile, 'add', directory], cwd)) return;
    console.warn('[dev:dsh] dsh plugin add failed; linking the staged package directly instead.');
  } else {
    console.warn('[dev:dsh] no dsh CLI found; linking the staged package directly instead.');
  }
  if (await linkLocalBuild(inspection.target, directory)) return;
  console.warn('[dev:dsh] --install failed; install manually:');
  console.warn(`[dev:dsh]   ${installCommand(profile, directory)}`);
  console.warn(`[dev:dsh] or in DSH: Plugins → Add plugin → ${directory}`);
}

/**
 * Link the staged package into a profile by editing its manifest and node_modules directly.
 * This is the fallback when the dsh CLI cannot be found. It does not install dependencies,
 * so the staged package must resolve its own imports from this workspace.
 * @returns Whether the profile now composes the local build.
 */
export async function linkLocalBuild(
  target: ProfileTarget,
  localBuildDirectory: string,
): Promise<boolean> {
  if (!(await isDirectory(localBuildDirectory))) {
    console.warn(`[dev:dsh] ${localBuildDirectory} is missing; run the build before installing.`);
    return false;
  }
  const manifestPath = path.join(target.directory, 'package.json');
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch {
    console.warn(`[dev:dsh] ${manifestPath} is missing; run DSH once to initialize this profile.`);
    return false;
  }
  if (!isRecord(manifest) || !isRecord(manifest.dsh) || !isRecord(manifest.dsh.profile)) {
    console.warn(`[dev:dsh] ${manifestPath} is not a DSH profile manifest; left it unchanged.`);
    return false;
  }
  const profile = manifest.dsh.profile;
  const bundles = profile.bundles;
  if (!Array.isArray(bundles) || bundles.some((bundle) => typeof bundle !== 'string')) {
    console.warn(`[dev:dsh] ${manifestPath} has invalid dsh.profile.bundles; left it unchanged.`);
    return false;
  }
  const dependencies = isRecord(manifest.dependencies) ? manifest.dependencies : {};
  const nextManifest = {
    ...manifest,
    dependencies: { ...dependencies, [PLUGIN_PACKAGE]: `link:${localBuildDirectory}` },
    dsh: {
      ...manifest.dsh,
      profile: {
        ...profile,
        bundles: bundles.includes(PLUGIN_PACKAGE) ? bundles : [...bundles, PLUGIN_PACKAGE],
      },
    },
  };
  try {
    await copyFile(manifestPath, `${manifestPath}.cospace-debug-backup-${stamp()}`);
    await writeFileAtomically(manifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`);
  } catch (error: unknown) {
    console.warn(
      `[dev:dsh] could not update ${manifestPath}: ${error instanceof Error ? error.message : 'unexpected failure'}`,
    );
    return false;
  }
  try {
    await ensureProfileLink(
      path.join(target.directory, 'node_modules', PLUGIN_PACKAGE),
      localBuildDirectory,
    );
  } catch (error: unknown) {
    console.warn(
      `[dev:dsh] could not link ${PLUGIN_PACKAGE} into ${target.directory}: ${error instanceof Error ? error.message : 'unexpected failure'}`,
    );
    return false;
  }
  const evidence = await readProfileEvidence(target, localBuildDirectory);
  const status = evaluateLocalPlugin(evidence);
  if (!status.installed) {
    console.warn(
      `[dev:dsh] linked ${PLUGIN_PACKAGE} but the profile still does not load this build: ${status.gaps.join(', ')}.`,
    );
    return false;
  }
  console.log(
    `[dev:dsh] linked ${PLUGIN_PACKAGE} -> ${localBuildDirectory} in DSH profile "${target.name}"; restart DSH to load it.`,
  );
  return true;
}

/** Point the profile's node_modules entry at this workspace, moving any other copy aside. */
async function ensureProfileLink(linkPath: string, localBuildDirectory: string): Promise<void> {
  const current = await realPathOrNull(linkPath);
  if (current !== null && path.resolve(current) === path.resolve(localBuildDirectory)) return;
  const existing = await lstatOrNull(linkPath);
  if (existing !== null) {
    const moved = `${linkPath}.cospace-debug-backup-${stamp()}`;
    await rename(linkPath, moved);
    console.warn(`[dev:dsh] moved the previous ${PLUGIN_PACKAGE} entry to ${moved}.`);
  }
  await mkdir(path.dirname(linkPath), { recursive: true });
  await symlink(localBuildDirectory, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

/**
 * Check whether the DSH host loads this build, install it when `--install` chose one
 * profile, and report the outcome. A probe failure never stops the watcher.
 */
async function checkDshHost(options: DevOptions): Promise<void> {
  const localBuildDirectory = (await realPathOrNull(LOCAL_BUILD_DIR)) ?? LOCAL_BUILD_DIR;
  let selection: ProfileSelection;
  let inspections: readonly ProfileInspection[];
  let justInstalled = false;
  try {
    selection = await resolveProfileTargets(options.profile, {
      profileDirectory: optionalEnv('DSH_PROFILE_DIR'),
      profileName: optionalEnv('DSH_PROFILE'),
      home: optionalEnv('DSH_HOME'),
      userHome: os.homedir(),
    });
    inspections = await inspectProfiles(selection.targets, localBuildDirectory);
  } catch (error: unknown) {
    console.warn(
      `[dev:dsh] could not inspect DSH profiles: ${error instanceof Error ? error.message : 'unexpected failure'}`,
    );
    return;
  }
  if (options.install) {
    const choice = chooseInstallTarget(inspections);
    if (choice !== null && 'chosen' in choice) {
      await installLocalBuild(choice.chosen);
      inspections = await inspectProfiles(selection.targets, localBuildDirectory);
      justInstalled = true;
    } else if (choice !== null) {
      const names = choice.ambiguous.map((inspection) => inspection.target.name).join(', ');
      console.warn(
        `[dev:dsh] --install needs one profile; pass --profile <name> (candidates: ${names}).`,
      );
    }
  }
  reportLocalPluginSelection(selection, inspections, localBuildDirectory, justInstalled);
}

/** Run one build step, rejecting with the step name when it fails. */
function runStep(relativePath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const env = ['scripts/build-client.mts', 'scripts/build-dsh.mts'].includes(relativePath)
      ? { ...process.env, COSPACE_DSH_WORKSPACE_DEBUG: '1', COSPACE_DEBUG_BUILD: '1' }
      : process.env;
    const child = spawn(process.execPath, [path.join(root, relativePath)], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (code === 0) return resolve();
      reject(new Error(`${relativePath} exited with ${code ?? signal}`));
    });
  });
}

/** The `+local` stamp the client bundle carries, or a placeholder when the build predates it. */
async function readBuildStamp() {
  const bundle = await readFile(path.join(root, 'adapters/dsh/client.js'), 'utf8');
  return BUILD_STAMP.exec(bundle)?.[0] ?? 'unversioned';
}

/** Rebuild the client bundle and the installable package once, reporting duration and stamp. */
async function buildOnce(reason: string): Promise<void> {
  const startedAt = Date.now();
  for (const step of BUILD_STEPS) await runStep(step);
  const duration = Date.now() - startedAt;
  const stamp = await readBuildStamp();
  const time = new Date().toLocaleTimeString();
  console.log(`[dev:dsh] ${time} ${stamp} in ${duration}ms ${reason}`);
  await refreshInstalledSkills();
}

/**
 * Refresh CoSpace-managed skill copies after a rebuild.
 *
 * DSH itself learns the contract from the system prompt, so a rebuild only reaches other
 * Agents through their installed skill file. Every installed copy is refreshed because a
 * stale skill changes what the Agent does; a failure here never fails the build.
 */
async function refreshInstalledSkills(): Promise<void> {
  try {
    const results = await syncInstalledSkills(cospaceReviewSkill(), { apply: true });
    const updated = results.filter(
      (result) => result.outcome === 'updated' || result.outcome === 'replaced',
    );
    if (updated.length > 0) {
      const names = updated.map((result) => result.agent).join(', ');
      console.log(`[dev:dsh] refreshed the CoSpace skill for ${names}`);
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'unexpected failure';
    console.warn(`[dev:dsh] could not refresh installed skills: ${message}`);
  }
}

/** The value of an environment variable, treating empty and whitespace-only as unset. */
function optionalEnv(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.trim() === '' ? undefined : value.trim();
}

/** Whether a value is a plain object, the only shape a JSON document may have here. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a rejected promise carries this Node.js error code. */
function isErrorWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

/** Whether a filesystem entry exists as a regular file. */
async function isRegularFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/** Resolve a path through symlinks, or null when it does not exist. */
async function realPathOrNull(target: string): Promise<string | null> {
  try {
    return await realpath(target);
  } catch {
    return null;
  }
}

/** `lstat` a path without following symlinks, or null when nothing is there. */
async function lstatOrNull(target: string): Promise<Stats | null> {
  try {
    return await lstat(target);
  } catch {
    return null;
  }
}

/** Whether a filesystem entry exists as a directory. */
async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

/** A filesystem-safe local timestamp for backup names. */
function stamp(): string {
  return new Date().toISOString().replaceAll(':', '').replaceAll('.', '-');
}

/** Replace a text file through a sibling temporary file, keeping its permission bits. */
async function writeFileAtomically(file: string, text: string): Promise<void> {
  const temporary = `${file}.cospace-debug-${process.pid}.tmp`;
  const mode = (await stat(file)).mode & 0o777;
  try {
    await writeFile(temporary, text, { encoding: 'utf8', mode });
    await rename(temporary, file);
  } catch (error: unknown) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

/** Whether a command exists and answers the given arguments successfully. */
function commandSucceeds(command: string, args: readonly string[]): boolean {
  try {
    const result = spawnSync(command, [...args], {
      encoding: 'utf8',
      stdio: 'ignore',
      timeout: 10_000,
    });
    return result.error === undefined && result.status === 0;
  } catch {
    return false;
  }
}

async function main() {
  const command = parseDevOptions(process.argv.slice(2));
  if (command.kind === 'help') {
    console.log(USAGE);
    return;
  }
  if (command.kind === 'error') {
    console.error(`[dev:dsh] ${command.message}`);
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const options = command.options;
  console.log(`[dev:dsh] watching ${WATCH_PREFIXES.join(', ')} (Ctrl-C to stop)`);

  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let queuedPath: string | null = null;

  async function pump() {
    if (running) return;
    running = true;
    try {
      while (queuedPath !== null) {
        const changed = queuedPath;
        queuedPath = null;
        await buildOnce(`(${changed})`).catch((error: unknown) => {
          console.error(
            `[dev:dsh] build failed, still watching: ${error instanceof Error ? error.message : 'unexpected failure'}`,
          );
        });
      }
    } finally {
      running = false;
    }
    if (queuedPath !== null) void pump();
  }

  function request(changedPath: string) {
    queuedPath = changedPath;
    clearTimeout(timer);
    timer = setTimeout(() => {
      void pump();
    }, DEBOUNCE_MS);
  }

  await buildOnce('(initial build)').catch((error: unknown) => {
    console.error(
      `[dev:dsh] initial build failed: ${error instanceof Error ? error.message : 'unexpected failure'}`,
    );
  });

  await checkDshHost(options);

  const watchers = new Map<string, FSWatcher>();
  for (const directory of WATCH_PREFIXES) {
    const watcher = watch(path.join(root, directory), { recursive: true }, (_event, filename) => {
      if (filename === null || filename === undefined) return;
      const relativePath = path.join(directory, filename.toString());
      if (shouldRebuild(relativePath)) request(relativePath);
    });
    watcher.on('error', (error: Error) => {
      console.error(`[dev:dsh] watcher error for ${directory}: ${error.message}`);
    });
    watchers.set(directory, watcher);
  }

  const stop = () => {
    for (const watcher of watchers.values()) watcher.close();
    clearTimeout(timer);
    console.log('\n[dev:dsh] stopped');
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  console.log(
    '[dev:dsh] save a source file to rebuild adapters/dsh/dist; reload the linked plugin in DSH if needed',
  );
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(`[dev:dsh] ${error instanceof Error ? error.message : 'unexpected failure'}`);
    process.exitCode = 1;
  });
}
