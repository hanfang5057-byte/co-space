import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  commandFor,
  pinInstallCommands,
  reviewInstallCommands,
  SURFACES,
} from '../scripts/sync-install-commands.mts';
import { inspectTarball } from '../scripts/verify-tarball.mts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BLOCK = 512;
const release = JSON.parse(readFileSync(path.join(root, 'release/npm-version.json'), 'utf8'));

/** Build one ustar header block with a correct checksum. */
function header(name: string, size: number, type = '0') {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, 'latin1');
  block.write('0000644\0', 100, 'latin1');
  block.write('0000000\0', 108, 'latin1');
  block.write('0000000\0', 116, 'latin1');
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  block.write('00000000000\0', 136, 'latin1');
  block.write('        ', 148, 'latin1');
  block.write(type, 156, 'latin1');
  block.write('ustar\0', 257, 'latin1');
  block.write('00', 263, 'latin1');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return block;
}

/** Raw tar stream; `terminator` lets a test omit the two zero blocks. */
function tarStream(
  files: Record<string, string>,
  { terminator = true }: { terminator?: boolean } = {},
) {
  const parts = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    parts.push(
      header(name, data.length),
      data,
      Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK),
    );
  }
  if (terminator) parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

test('accepts a well-formed tarball', () => {
  const archive = gzipSync(
    tarStream({
      'package/package.json': '{"name":"dsh-plugin-space"}',
      'package/index.js': 'export {};',
    }),
  );
  const { entries, terminatorOffset } = inspectTarball(archive, 'sample');
  assert.deepEqual(
    entries.map((entry) => entry.name),
    ['package/package.json', 'package/index.js'],
  );
  assert.equal(entries[0]!.size, '{"name":"dsh-plugin-space"}'.length);
  assert.ok(terminatorOffset > 0);
});

test('rejects an archive truncated before the end-of-archive terminator', () => {
  // This is the exact shape shipped as dsh-plugin-space@0.0.0-stage: real
  // entries, then EOF with no terminator, which pnpm reports as
  // `Unexpected end of TAR archive at offset N`.
  const truncated = gzipSync(
    tarStream({ 'package/package.json': '{"name":"dsh-plugin-space"}' }, { terminator: false }),
  );
  assert.throws(() => inspectTarball(truncated, 'truncated'), /missing end-of-archive terminator/);
});

test('rejects a header whose checksum does not match its contents', () => {
  const tar = tarStream({ 'package/index.js': 'export {};' });
  tar.write('X', 0, 'latin1'); // corrupt the name after the checksum was computed
  assert.throws(() => inspectTarball(gzipSync(tar), 'corrupt'), /header checksum mismatch/);
});

test('rejects payload that is not gzip data', () => {
  assert.throws(() => inspectTarball(Buffer.from('not a tarball'), 'plain'), /not valid gzip data/);
});

test('flags a floating dist-tag as both stale and unsafe', () => {
  const review = reviewInstallCommands(
    '<code>dsh plugin add dsh-plugin-space@rc</code>',
    release.version,
  );
  assert.deepEqual(review.floating, ['dsh plugin add dsh-plugin-space@rc']);
  assert.deepEqual(review.stale, ['dsh plugin add dsh-plugin-space@rc']);
});

test('flags a bare command, which resolves through the latest tag', () => {
  const review = reviewInstallCommands('dsh plugin add dsh-plugin-space', release.version);
  assert.deepEqual(review.stale, ['dsh plugin add dsh-plugin-space']);
  assert.deepEqual(review.floating, []);
});

test('accepts the pinned command and the generic placeholder', () => {
  const pinned = reviewInstallCommands(
    `<code>${commandFor(release.version)}</code>`,
    release.version,
  );
  assert.deepEqual(pinned.stale, []);
  assert.deepEqual(pinned.floating, []);
  assert.equal(pinned.missing, false);

  const generic = reviewInstallCommands(
    '`dsh plugin add dsh-plugin-space@<version>`',
    release.version,
  );
  assert.deepEqual(generic.stale, []);
  assert.deepEqual(generic.floating, []);
});

test('reports a surface that advertises no command at all', () => {
  assert.equal(reviewInstallCommands('nothing here', release.version).missing, true);
});

test('rewriting pins concrete commands and leaves placeholders untouched', () => {
  const text = [
    '<code>dsh plugin add dsh-plugin-space@rc</code>',
    '`dsh plugin add dsh-plugin-space@<version>`',
    '`dsh plugin add dsh-plugin-space`',
  ].join('\n');
  assert.equal(
    pinInstallCommands(text, release.version),
    [
      `<code>${commandFor(release.version)}</code>`,
      '`dsh plugin add dsh-plugin-space@<version>`',
      `\`${commandFor(release.version)}\``,
    ].join('\n'),
  );
});

test('every checked-in install surface advertises the release version', () => {
  for (const relative of SURFACES) {
    const review = reviewInstallCommands(
      readFileSync(path.join(root, relative), 'utf8'),
      release.version,
    );
    assert.equal(review.missing, false, `${relative} must advertise an install command`);
    assert.deepEqual(review.stale, [], `${relative} must advertise ${commandFor(release.version)}`);
    assert.deepEqual(review.floating, [], `${relative} must not advertise a floating dist-tag`);
  }
});

test('CI gates the site command on the published version', () => {
  // The built page must be pinned to the registry's stable latest version,
  // independently from an in-progress release candidate.
  const workflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  assert.match(workflow, /npm run build:site -- --registry-latest/);
  assert.match(workflow, /verify-site-install-command\.mts --built --wait-for-registry/);
});

test('main is the single candidate source and a protected product tag publishes exact bytes', () => {
  assert.equal(existsSync(path.join(root, '.github/workflows/release.yml')), false);
  const prepareDsh = readFileSync(path.join(root, '.github/workflows/prepare-dsh.yml'), 'utf8');
  assert.match(prepareDsh, /workflow_dispatch:/);
  assert.doesNotMatch(prepareDsh, /^\s{2}push:/m);
  assert.match(prepareDsh, /gh release create "\$TAG" --draft/);
  assert.doesNotMatch(prepareDsh, /npm publish/);
  assert.match(prepareDsh, /actions\/attest-build-provenance@/);

  const publishDsh = readFileSync(path.join(root, '.github/workflows/publish-dsh.yml'), 'utf8');
  assert.match(publishDsh, /tags:\s*\n\s*- 'dsh-v\*'/);
  assert.doesNotMatch(publishDsh, /branches:\s*\n\s*- main/);
  assert.match(publishDsh, /gh release download "\$TAG"/);
  assert.match(publishDsh, /release-manifest\.mts verify/);
  assert.match(publishDsh, /verify-release-provenance\.mts/);
  assert.match(publishDsh, /npm publish "\$NPM_TARBALL"/);
  assert.doesNotMatch(publishDsh, /npm run pack:dsh/);
  assert.doesNotMatch(publishDsh, /git tag -a/);

  const companionCandidate = readFileSync(
    path.join(root, '.github/workflows/build-companion.yml'),
    'utf8',
  );
  assert.match(companionCandidate, /workflow_dispatch:/);
  assert.doesNotMatch(companionCandidate, /^\s{2}push:/m);
  assert.match(companionCandidate, /gh release create "\$TAG" --draft/);
  assert.doesNotMatch(companionCandidate, /--draft=false/);
  const companionPublisher = readFileSync(
    path.join(root, '.github/workflows/publish-companion.yml'),
    'utf8',
  );
  assert.match(companionPublisher, /tags:\s*\n\s*- 'companion-v\*'/);
  assert.match(companionPublisher, /release-manifest\.mts verify/);
  assert.match(companionPublisher, /verify-release-provenance\.mts/);
  assert.match(companionPublisher, /-F draft=false/);
  assert.doesNotMatch(companionPublisher, /cargo build|sign-companion-update/);

  const extensionCandidate = readFileSync(
    path.join(root, '.github/workflows/prepare-browser-extension.yml'),
    'utf8',
  );
  assert.match(extensionCandidate, /uses: \.\/\.github\/workflows\/e2e-companion\.yml/);
  assert.match(extensionCandidate, /needs: preflight/);
  assert.match(extensionCandidate, /gh release create "\$TAG" --draft/);
  assert.doesNotMatch(extensionCandidate, /publish-chrome-web-store\.mts publish/);

  const extensionPublisher = readFileSync(
    path.join(root, '.github/workflows/publish-browser-extension.yml'),
    'utf8',
  );
  assert.match(extensionPublisher, /workflow_dispatch:/);
  assert.match(extensionPublisher, /inputs:\s*\n\s*tag:/);
  assert.match(extensionPublisher, /environment: chrome-web-store/);
  assert.match(extensionPublisher, /release-manifest\.mts verify/);
  assert.match(extensionPublisher, /publish-chrome-web-store\.mts validate/);
  assert.match(extensionPublisher, /publish-chrome-web-store\.mts publish/);
  assert.doesNotMatch(extensionPublisher, /npm run build:browser-extension/);
  assert.doesNotMatch(extensionPublisher, /^\s{2}push:/m);
  assert.doesNotMatch(extensionPublisher, /smoke:browser-companion|agent-co-space/);
  const companionAcceptance = readFileSync(
    path.join(root, '.github/workflows/e2e-companion.yml'),
    'utf8',
  );
  assert.match(companionAcceptance, /workflow_call:/);
  assert.match(companionAcceptance, /uses: \.\/\.github\/actions\/companion-round-trip/);
  assert.match(companionAcceptance, /verify-extension-package\.mts.*--store/);
  assert.match(companionAcceptance, /COSPACE_E2E_EXTENSION:.*\/extension-package/);
  const roundTrip = readFileSync(
    path.join(root, '.github/actions/companion-round-trip/action.yml'),
    'utf8',
  );
  assert.match(
    roundTrip,
    /cargo build --locked --manifest-path apps\/cospace-companion\/Cargo\.toml/,
  );
  assert.match(roundTrip, /check-scope\.mts release extension/);
  // The Node MCP Companion is no longer an npm product: the Rust binary ships as
  // GitHub Release assets, so the retired publisher must stay gone.
  assert.doesNotMatch(publishDsh, /agent-co-space|publish-local-server/);
  assert.equal(existsSync(path.join(root, '.github/workflows/publish-local-server.yml')), false);
});

test('one-command installers serialize installs and roll back only their own writes', () => {
  for (const relative of ['install/install.sh', 'install/install.ps1']) {
    const installer = readFileSync(path.join(root, relative), 'utf8');
    assert.match(installer, /\.install\.lock/, `${relative} must take an install lock`);
    assert.match(
      installer,
      /installation is already running/i,
      `${relative} must reject a concurrent installer clearly`,
    );
    assert.match(
      installer,
      /changed outside this installation/,
      `${relative} must report external changes during rollback`,
    );
    assert.match(
      installer,
      /recovery backups:/,
      `${relative} must preserve recovery material on conflict`,
    );
  }
});

test('one-command installers install the Rust Companion without a Node runtime', () => {
  for (const relative of ['install/install.sh', 'install/install.ps1']) {
    const installer = readFileSync(path.join(root, relative), 'utf8');
    // The published archive, its checksum sidecar and the host registration are
    // the install contract; a missing sidecar would make the download unverified.
    assert.match(installer, /downloads\/browser-companion/);
    assert.match(installer, /latest\.txt/);
    assert.match(installer, /\.sha256/);
    assert.match(
      installer,
      /^Rebuild a managed registration: .*" install-host --extension-id <id>$/m,
    );
    assert.match(installer, /^Troubleshoot with: .*" doctor$/m);
    assert.doesNotMatch(installer, /repair-host/);
    assert.match(installer, /--extension-id/);
    // The retired Node installer must not come back through this path.
    assert.doesNotMatch(installer, /cospace-agent-space/);
    // Identity travels with the install: both installers forward the label into
    // the MCP configuration they print.
    assert.match(installer, /--agent/);
  }
});

test('market mirror checks stay out of the release path', () => {
  const mirrorWorkflow = readFileSync(
    path.join(root, '.github/workflows/verify-market-mirrors.yml'),
    'utf8',
  );
  assert.match(mirrorWorkflow, /scripts\/verify-market-mirrors\.mjs/);
  // Retired GitHub Pages must not stay in the mirror list, or the check would
  // keep probing a host that no longer serves the index.
  const mirrorScript = readFileSync(path.join(root, 'scripts/verify-market-mirrors.mjs'), 'utf8');
  assert.match(mirrorScript, /https:\/\/cospace\.hakov\.cn\/market\/index\.json/);
  assert.doesNotMatch(mirrorScript, /github\.io/);
});

test('release CI uses one blocking runner and keeps platform checks separate', () => {
  const ciWorkflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
  const platformWorkflow = readFileSync(
    path.join(root, '.github/workflows/ci-platforms.yml'),
    'utf8',
  );
  assert.match(ciWorkflow, /Verify workspace \(ubuntu-latest, Node 24\)/);
  assert.doesNotMatch(ciWorkflow, /matrix:/);
  assert.match(platformWorkflow, /schedule:/);
  assert.match(platformWorkflow, /workflow_dispatch:/);
  assert.match(platformWorkflow, /windows-latest/);
  assert.match(platformWorkflow, /macos-latest/);
  // Every platform leg is blocking: a failing platform must fail the workflow.
  assert.match(platformWorkflow, /ubuntu-latest/);
  assert.doesNotMatch(platformWorkflow, /continue-on-error|advisory/);
  assert.match(platformWorkflow, /node-version: 22\.22\.2/);
});
