import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { zipSync } from 'fflate';
import {
  commandFor,
  pinInstallCommands,
  reviewInstallCommands,
  SURFACES,
} from '../scripts/sync-install-commands.mts';
import {
  createTarGz,
  createZip,
  readCompanionArchiveBinary,
} from '../scripts/build-companion-assets.mts';
import { inspectTarball } from '../scripts/verify-tarball.mts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BLOCK = 512;
const release = JSON.parse(readFileSync(path.join(root, 'release/npm-version.json'), 'utf8'));

/** Build one ustar header block with a correct checksum. */
function header(name: string, size: number, type = '0', mode = 0o644) {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, 'latin1');
  block.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'latin1');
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

function archiveFromEntries(
  entries: readonly {
    name: string;
    content?: string;
    type?: string;
    mode?: number;
    modeOnly?: boolean;
  }[],
) {
  const parts = [];
  for (const entry of entries) {
    if (entry.modeOnly) {
      const block = header(entry.name, 0, entry.type ?? '0', entry.mode ?? 0o755);
      parts.push(block);
      continue;
    }
    const data = Buffer.from(entry.content ?? '');
    parts.push(
      header(entry.name, data.length, entry.type ?? '0', entry.mode ?? 0o755),
      data,
      Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK),
    );
  }
  if (!entries.some((entry) => entry.modeOnly)) parts.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(parts));
}

test('Companion archives must contain one non-empty regular executable', () => {
  const binary = new Uint8Array([1, 2, 3]);
  const tarAsset = { file: 'a.tar.gz', format: 'tar.gz', binary: 'cospace-companion' } as const;
  const zipAsset = { file: 'a.zip', format: 'zip', binary: 'cospace-companion.exe' } as const;
  assert.deepEqual(
    readCompanionArchiveBinary(createTarGz('cospace-companion', binary), tarAsset),
    binary,
  );
  assert.deepEqual(
    readCompanionArchiveBinary(createZip('cospace-companion.exe', binary), zipAsset),
    binary,
  );
  assert.throws(
    () => readCompanionArchiveBinary(createTarGz('cospace-companion', new Uint8Array()), tarAsset),
    /empty/,
  );
  assert.throws(
    () =>
      readCompanionArchiveBinary(createZip('cospace-companion.exe', new Uint8Array()), zipAsset),
    /empty/,
  );
  assert.throws(
    () => readCompanionArchiveBinary(createTarGz('cospace-companion', binary, 0o644), tarAsset),
    /mode 0755/,
  );
  assert.throws(
    () =>
      readCompanionArchiveBinary(
        archiveFromEntries([
          { name: 'cospace-companion', content: 'x' },
          { name: 'extra', content: 'y' },
        ]),
        tarAsset,
      ),
    /only cospace-companion at the archive root/,
  );
  assert.throws(
    () =>
      readCompanionArchiveBinary(
        archiveFromEntries([{ name: 'cospace-companion', modeOnly: true, type: '2', mode: 0o777 }]),
        tarAsset,
      ),
    /not a regular file/,
  );
  assert.throws(
    () =>
      readCompanionArchiveBinary(
        zipSync(
          {
            'cospace-companion.exe': [binary, { os: 3, attrs: (0o120777 << 16) >>> 0 }],
          },
          { mtime: new Date(1980, 0, 1) },
        ),
        zipAsset,
      ),
    /regular file/,
  );
});

test(
  'installer rejects malformed Companion archives before touching existing state',
  {
    skip:
      process.platform === 'win32'
        ? 'install.sh targets macOS and Linux'
        : !spawnSync('sh', ['-c', 'exit 0']).error
          ? false
          : 'sh is required',
  },
  (t) => {
    const sandbox = mkdtempSync(path.join(os.tmpdir(), 'cospace-archive-'));
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));
    const home = path.join(sandbox, 'home');
    const tmp = path.join(sandbox, 'tmp');
    const shim = path.join(sandbox, 'shim');
    const site = path.join(sandbox, 'site');
    const versionDir = path.join(site, 'downloads/browser-companion/1.2.3');
    for (const directory of [home, tmp, shim, versionDir])
      mkdirSync(directory, { recursive: true });
    const platform = `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${
      process.arch === 'arm64' ? 'arm64' : 'x64'
    }`;
    const archiveName = `cospace-companion-${platform}.tar.gz`;
    const archivePath = path.join(versionDir, archiveName);
    const curl = path.join(shim, 'curl');
    writeFileSync(
      curl,
      `#!/bin/sh
out=
url=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    --connect-timeout|--max-time|--retry|--retry-delay) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
[ -n "$out" ] && [ -n "$url" ] || exit 2
src=\${url#file://}
[ -f "$src" ] || exit 22
cp "$src" "$out"
`,
    );
    chmodSync(curl, 0o755);
    const installRoot =
      process.platform === 'darwin'
        ? path.join(home, '.cospace-companion')
        : path.join(home, '.local/share/cospace-companion');
    const versionRoot = path.join(installRoot, 'versions/1.0.0');
    const target = path.join(versionRoot, 'cospace-companion');
    const entry = path.join(installRoot, 'bin/cospace-companion');
    const sentinel = path.join(home, 'sentinel');
    mkdirSync(versionRoot, { recursive: true });
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(target, 'old-binary');
    chmodSync(target, 0o755);
    symlinkSync(target, entry);
    writeFileSync(sentinel, 'keep');
    const before = {
      target: readFileSync(target),
      entry: readlinkSync(entry),
      sentinel: readFileSync(sentinel),
    };
    const cases = [
      {
        entries: [
          { name: 'cospace-companion', content: 'x' },
          { name: 'extra', content: 'y' },
        ],
        error: /only cospace-companion|only cospace-companion at its root/,
      },
      { entries: [{ name: 'other', content: 'x' }], error: /only cospace-companion/ },
      {
        entries: [
          { name: 'cospace-companion', content: 'x' },
          { name: 'cospace-companion', content: 'y' },
        ],
        error: /only cospace-companion/,
      },
      {
        entries: [{ name: 'cospace-companion', modeOnly: true, type: '2', mode: 0o777 }],
        error: /regular file/,
      },
      { entries: [{ name: 'cospace-companion', content: '' }], error: /empty/ },
      { entries: [{ name: './cospace-companion', content: 'x' }], error: /only cospace-companion/ },
    ];
    for (const testCase of cases) {
      const archive = archiveFromEntries(testCase.entries);
      writeFileSync(archivePath, archive);
      writeFileSync(
        `${archivePath}.sha256`,
        `${createHash('sha256').update(archive).digest('hex')}  ${archiveName}\n`,
      );
      const script = path.join(sandbox, 'install.sh');
      writeFileSync(
        script,
        readFileSync(path.join(root, 'install/install.sh'), 'utf8').replace(
          '__COSPACE_INSTALL_PINS__',
          [
            '1.2.3',
            archiveName,
            createHash('sha256').update(archive).digest('hex'),
            '0'.repeat(64),
          ].join('|'),
        ),
      );
      const result = spawnSync(
        'sh',
        [script, '--version', '1.2.3', '--extension-id', 'a'.repeat(32)],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            HOME: home,
            XDG_CONFIG_HOME: path.join(home, '.config'),
            XDG_DATA_HOME: path.join(home, '.local/share'),
            COSPACE_SITE_BASE: `file://${site}`,
            PATH: `${shim}:${process.env.PATH ?? ''}`,
            TMPDIR: tmp,
          },
          timeout: 30000,
        },
      );
      assert.notEqual(result.status, 0, testCase.entries.map((entry) => entry.name).join(','));
      assert.match(result.stderr, testCase.error);
      assert.deepEqual(readFileSync(target), before.target);
      assert.equal(readlinkSync(entry), before.entry);
      assert.deepEqual(readFileSync(sentinel), before.sentinel);
    }
  },
);

test('PowerShell installer validates archive entries before extraction', () => {
  const ps1 = readFileSync(path.join(root, 'install/install.ps1'), 'utf8');
  const verifyCall = ps1.indexOf('Assert-CompanionArchive -ArchivePath $zip');
  const expandCall = ps1.indexOf('Expand-Archive -LiteralPath $zip');
  assert.ok(verifyCall >= 0 && verifyCall < expandCall);
  assert.match(ps1, /System\.IO\.Compression\.ZipFile/);
  assert.match(ps1, /\$unixType -ne 0 -and \$unixType -ne 0x8000/);
  assert.match(ps1, /\$staged\[0\]\.Length -le 0/);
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
  assert.match(workflow, /fetch-companion-assets\.mts/);
  assert.match(workflow, /npm run build:site:release -- --registry-latest/);
  assert.match(workflow, /verify-site-install-command\.mts --built --wait-for-registry --rehearse/);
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

  const dshCandidateJob = /^  candidate:\n([\s\S]*?)(?=^  [\w-]+:\n)/mu.exec(publishDsh)?.[1];
  assert.ok(dshCandidateJob, 'DSH publish workflow must fetch drafts in a dedicated job');
  assert.match(dshCandidateJob, /contents: write/u);
  assert.match(dshCandidateJob, /gh release download/u);
  const dshVerifyJob = /^  verify:\n([\s\S]*?)(?=^  [\w-]+:\n)/mu.exec(publishDsh)?.[1];
  assert.ok(dshVerifyJob);
  assert.match(dshVerifyJob, /needs: candidate/u);
  assert.match(dshVerifyJob, /download-artifact/u);
  assert.doesNotMatch(dshVerifyJob, /contents: write/u);
  assert.doesNotMatch(dshVerifyJob, /gh release download/u);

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
  assert.doesNotMatch(extensionCandidate, /publish-chrome-web-store|CWS_/);

  const extensionPublisher = readFileSync(
    path.join(root, '.github/workflows/publish-browser-extension.yml'),
    'utf8',
  );
  assert.match(extensionPublisher, /tags:\s*\n\s*\s*- 'extension-v\*'/);
  assert.doesNotMatch(extensionPublisher, /workflow_dispatch:/);
  assert.doesNotMatch(extensionPublisher, /environment: chrome-web-store/);
  assert.doesNotMatch(extensionPublisher, /publish-chrome-web-store|CWS_/);
  assert.match(extensionPublisher, /release-manifest\.mts verify/);
  assert.match(extensionPublisher, /verify-release-provenance\.mts/);
  assert.match(extensionPublisher, /-F draft=false/);
  assert.doesNotMatch(extensionPublisher, /npm run build:browser-extension/);
  assert.doesNotMatch(extensionPublisher, /smoke:browser-companion|agent-co-space/);
  assert.equal(existsSync(path.join(root, 'scripts/publish-chrome-web-store.mts')), false);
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
  for (const [name, workflow] of [
    ['dsh', publishDsh],
    ['companion', companionPublisher],
    ['extension', extensionPublisher],
  ] as const) {
    assert.doesNotMatch(
      workflow,
      /git cat-file -t/,
      `${name} must not rely on the checkout action's rewritten tag ref`,
    );
    assert.match(workflow, /git\/ref\/tags\/\$tag/, `${name} must verify the remote tag object`);
    assert.match(workflow, /git\/tags\/\$tag_sha/, `${name} must verify the annotated tag target`);
  }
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

test('site deployments follow site changes and Companion releases, not every product release', () => {
  const workflow = readFileSync(path.join(root, '.github/workflows/deploy-site.yml'), 'utf8');
  assert.match(
    workflow,
    /on:\n  push:\n    branches:\n      - main\n    paths:\n(?:      - '[^']+'\n)+  workflow_run:\n    workflows:\n      - ['"]Release: Companion['"]\n    types: \[completed\]\n  workflow_dispatch:/u,
  );
  assert.match(workflow, /'apps\/site\/\*\*'/u);
  assert.doesNotMatch(workflow, /'release\/npm-version\.json'/u);
  assert.match(workflow, /'scripts\/fetch-companion-assets\.mts'/u);
  assert.match(workflow, /'package-lock\.json'/u);
  assert.doesNotMatch(workflow, /Release: DSH plugin|Release: Browser extension/u);
  assert.match(workflow, /github\.event_name != 'workflow_run'/u);
  assert.match(workflow, /github\.event\.workflow_run\.conclusion == 'success'/u);
  assert.match(workflow, /permissions:\n  contents: read/u);
  assert.match(workflow, /persist-credentials: false/u);
  assert.match(workflow, /EDGEONE_DEPLOY_HOOK_URL: \$\{\{ secrets\.EDGEONE_DEPLOY_HOOK_URL \}\}/u);
  assert.match(workflow, /node scripts\/trigger-site-deploy\.mts/u);
  assert.doesNotMatch(workflow, /method: ["']POST["']/u);
});

test('DSH publishing no longer waits on the retired market workflow', () => {
  const publish = readFileSync(path.join(root, '.github/workflows/publish-dsh.yml'), 'utf8');
  assert.doesNotMatch(publish, /market/iu);
  assert.doesNotMatch(publish, /COSPACE_RELEASE_APP/u);
  assert.doesNotMatch(publish, /actions\/create-github-app-token/u);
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

test('native rehearsal rejects prefixed and prerelease pointers before running the installer', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'native-pointer-'));
  try {
    for (const version of ['v0.3.7', '0.3.7-beta.1', '0.3.7\n0.3.8']) {
      writeFileSync(path.join(directory, 'latest.txt'), version + '\n');
      const result = spawnSync(
        process.execPath,
        ['scripts/rehearse-native-install.mts', directory],
        { encoding: 'utf8' },
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /invalid stable pointer/);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('native upgrade rehearsal requires an independently rendered previous installer', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'native-upgrade-'));
  try {
    writeFileSync(path.join(directory, 'latest.txt'), '0.3.7\n');
    const result = spawnSync(
      process.execPath,
      ['scripts/rehearse-native-install.mts', directory, 'current.sh', '0.3.6'],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /previous installer required/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('retained native installation must reject damaged bytes, altered host and broken MCP despite present files', async (t) => {
  const { verifyNativeEntry } = await import('../scripts/rehearse-native-install.mts');
  const directory = mkdtempSync(path.join(os.tmpdir(), 'native-retained-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const entry = path.join(directory, 'cospace-companion');
  const file = path.join(directory, 'host.json');
  const expected = Buffer.from('#!/bin/sh\nexit 0\n');
  const manifest = {
    name: 'com.cospace.review_bridge',
    type: 'stdio',
    path: entry,
    allowed_origins: ['chrome-extension://' + 'a'.repeat(32) + '/'],
  };
  const probe = () => verifyNativeEntry(entry, expected, [file], '0.3.7', process.env);
  writeFileSync(entry, 'damaged', { mode: 0o700 });
  writeFileSync(file, JSON.stringify(manifest));
  assert.throws(probe, /entry differs/);
  writeFileSync(entry, expected);
  writeFileSync(file, JSON.stringify({ ...manifest, type: 'damaged' }));
  assert.throws(probe, /registration mismatch/);
  writeFileSync(file, JSON.stringify(manifest));
  assert.throws(probe, /MCP initialization failed/);
});

test('DSH version set, bump, check and sync cover install commands', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dsh-intent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = 'scripts/dsh-release-intent.mts';
  for (const file of [
    script,
    'scripts/compare-semver.mts',
    'scripts/sync-install-commands.mts',
    'release/npm-version.json',
    'adapters/dsh/package.json',
    'adapters/dsh/adapter.json',
    'package-lock.json',
    ...SURFACES,
  ]) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), readFileSync(path.join(root, file)));
  }
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { cwd: dir, encoding: 'utf8' });
  const file = path.join(dir, 'adapters/dsh/README.md');
  for (const [version, ...args] of [
    ['99.0.0', 'set', '99.0.0'],
    ['99.0.1', 'bump'],
  ] as const) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    const text = readFileSync(file, 'utf8');
    assert.ok(text.includes(commandFor(version)));
    assert.ok(text.includes('@<version>'));
    writeFileSync(file, text.replace(commandFor(version), commandFor('0.0.1')));
    assert.equal(run('check').status, 1);
    assert.equal(run('sync').status, 0);
    assert.equal(readFileSync(file, 'utf8'), text);
    assert.equal(run('check').status, 0);
  }
});
