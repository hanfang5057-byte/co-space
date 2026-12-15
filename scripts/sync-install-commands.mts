/**
 * Keep RC and package documentation pinned to the release version; Pages follows npm latest separately.
 *
 * Pinning is not cosmetic. pnpm 11 ships a default `minimumReleaseAge` supply
 * chain policy, and DSH installs plugins through pnpm. While the version behind
 * a floating tag (`@rc`, `@latest`, or a bare name resolving to `latest`) is
 * inside that window, pnpm 11.28.5 resolves the tag to the *lowest* published
 * version instead of the newest acceptable one. For this package the lowest
 * published version is `0.0.0-stage`, a deprecated placeholder whose tarball is
 * truncated, so the documented install command failed with
 * `ERR_PNPM_TARBALL_EXTRACT: Unexpected end of TAR archive` for a full day after
 * a release. pnpm excludes an explicit version from the age policy, so the
 * pinned form works immediately.
 *
 * Usage:
 *   node scripts/sync-install-commands.mts           # rewrite the surfaces
 *   node scripts/sync-install-commands.mts --check   # fail on drift, write nothing
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const COMMAND = /dsh plugin add dsh-plugin-space(?:@<version>|@[0-9A-Za-z.\-]+)?/g;
const FLOATING = /^dsh plugin add dsh-plugin-space@(?:rc|latest|next|beta|stable)$/;
/** Process documentation may name the shape of the command without pinning a release. */
const GENERIC = /^dsh plugin add dsh-plugin-space@<version>$/;
/**
 * Every checked-in surface that tells a user which version to install.
 *
 * The site literal is only the offline fallback — `scripts/build-site.mts`
 * replaces it with npm latest — but leaving it stale still makes `--offline`
 * builds and local previews advertise an old release, so it is synced here too.
 */
export const SURFACES = [
  'adapters/dsh/README.md',
  'README.md',
  'README.en.md',
  'apps/site/Site.tsx',
];

/** The command every install surface must advertise for one release. */
export const commandFor = (version: string): string => `dsh plugin add dsh-plugin-space@${version}`;

/**
 * Classify the install commands inside one surface.
 *
 * @param {string} text surface contents
 * @param {string} version release version
 */
export function reviewInstallCommands(text: string, version: string) {
  const commands = text.match(COMMAND) ?? [];
  const pinned = commandFor(version);
  const decisive = commands.filter((command) => !GENERIC.test(command));
  return {
    commands,
    pinned,
    missing: commands.length === 0,
    stale: [...new Set(decisive.filter((command) => command !== pinned))],
    floating: [...new Set(commands.filter((command) => FLOATING.test(command)))],
  };
}

/** Rewrite concrete commands to the release version, leaving `@<version>` placeholders alone. */
export function pinInstallCommands(text: string, version: string): string {
  return text.replace(COMMAND, (command) =>
    GENERIC.test(command) ? command : commandFor(version),
  );
}

async function main() {
  const root = path.resolve(import.meta.dirname, '..');
  const checkOnly = new Set(process.argv.slice(2)).has('--check');
  const release = JSON.parse(await readFile(path.join(root, 'release/npm-version.json'), 'utf8'));
  if (!SEMVER.test(release.version ?? '')) {
    console.error(
      `sync-install-commands: invalid release/npm-version.json version ${JSON.stringify(release.version)}`,
    );
    process.exit(1);
  }

  const problems = [];
  let changed = 0;

  for (const relative of SURFACES) {
    const absolute = path.join(root, relative);
    const before = await readFile(absolute, 'utf8');
    const review = reviewInstallCommands(before, release.version);

    if (review.missing) {
      problems.push(
        `${relative}: no advertised install command found; every install surface must name one`,
      );
      continue;
    }
    if (checkOnly) {
      for (const command of review.stale) {
        problems.push(
          `${relative}: advertises ${JSON.stringify(command)} instead of ${JSON.stringify(review.pinned)}`,
        );
      }
      for (const command of review.floating) {
        problems.push(
          `${relative}: ${JSON.stringify(command)} uses a floating dist-tag, which pnpm 11 resolves to the lowest published version while the tagged release is under its minimumReleaseAge`,
        );
      }
    }

    if (review.stale.length > 0 && !checkOnly) {
      await writeFile(absolute, pinInstallCommands(before, release.version));
      changed += review.stale.length;
      console.log(
        `sync-install-commands: ${relative}: pinned ${review.stale.length} command(s) to ${release.version}`,
      );
    }
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(`sync-install-commands: ${problem}`);
    if (checkOnly)
      console.error(
        'sync-install-commands: run `npm run sync:install-commands` and commit the result.',
      );
    process.exit(1);
  }

  console.log(
    checkOnly
      ? `sync-install-commands: ${SURFACES.length} surface(s) advertise ${commandFor(release.version)}`
      : `sync-install-commands: ${changed === 0 ? 'already pinned' : `updated ${changed} command(s)`} at ${release.version}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
