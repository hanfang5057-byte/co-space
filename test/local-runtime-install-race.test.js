import test from 'node:test';
import assert from 'node:assert/strict';
import { access, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureLocalDaemon, installedBuilds, installRuntimeVersion, localServiceStatus, stopLocalDaemon } from '../packages/local-runtime/src/manager.js';
import { LOCAL_PROTOCOL_VERSION } from '../packages/local-runtime/src/paths.js';

// The pretest build produces the runtime assets every cold start installs.
const sourceVersionHome = path.resolve('apps/local-server/dist');
const VERSION = '0.2.6-race';

const cached = ({ runtimeHome, version }) => path.join(runtimeHome, 'versions', `${version}-p${LOCAL_PROTOCOL_VERSION}`);

async function fixture(root, name, marker = '') {
  const home = path.join(root, name);
  await cp(sourceVersionHome, home, { recursive: true });
  if (marker) {
    const daemonPath = path.join(home, 'daemon.cjs');
    await writeFile(daemonPath, `${await readFile(daemonPath, 'utf8')}\n// ${marker}\n`);
  }
  return home;
}

test('concurrent cold starts install one runtime and share one daemon', { timeout: 60000 }, async () => {
  await access(path.join(sourceVersionHome, 'daemon.cjs'));
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-install-race-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  try {
    const starts = await Promise.all(Array.from({ length: 8 }, () => ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome, version: VERSION })));
    const pids = new Set(starts.map(start => start.pid));
    assert.equal(pids.size, 1, 'every caller must join the same daemon process');
    const buildId = starts[0].buildId;
    assert.match(buildId ?? '', /^[0-9a-f]{12}$/);
    for (const start of starts) assert.equal(start.buildId, buildId);
    const versions = (await readdir(path.join(runtimeHome, 'versions'))).filter(name => !name.includes('.staging-'));
    assert.deepEqual(versions, [`${VERSION}-p${LOCAL_PROTOCOL_VERSION}-${buildId}`]);
    assert.deepEqual((await readdir(path.join(runtimeHome, 'versions'))).filter(name => name.includes('.staging-')), [], 'no staging directory may be left behind');
  } finally {
    await stopLocalDaemon({ dataHome, runtimeHome, allowActiveUiSessions: true }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('concurrent installs of one build converge on a single directory', { timeout: 60000 }, async () => {
  await access(path.join(sourceVersionHome, 'daemon.cjs'));
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-install-converge-'));
  const runtimeHome = path.join(root, 'runtime');
  try {
    const installs = await Promise.all(Array.from({ length: 8 }, () => installRuntimeVersion({ sourceVersionHome, runtimeHome, version: VERSION })));
    assert.equal(new Set(installs.map(result => result.versionHome)).size, 1);
    assert.equal(new Set(installs.map(result => result.buildId)).size, 1);
    const { versionHome, buildId } = installs[0];
    assert.equal(versionHome, `${cached({ runtimeHome, version: VERSION })}-${buildId}`);
    const marker = JSON.parse(await readFile(path.join(versionHome, 'runtime.json'), 'utf8'));
    assert.equal(marker.version, VERSION);
    assert.equal(marker.protocolVersion, LOCAL_PROTOCOL_VERSION);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a damaged installed runtime is repaired once by concurrent installers', { timeout: 60000 }, async () => {
  await access(path.join(sourceVersionHome, 'daemon.cjs'));
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-install-repair-'));
  const runtimeHome = path.join(root, 'runtime');
  try {
    const { versionHome } = await installRuntimeVersion({ sourceVersionHome, runtimeHome, version: VERSION });
    const originalDaemon = await readFile(path.join(versionHome, 'daemon.cjs'), 'utf8');
    await writeFile(path.join(versionHome, 'daemon.cjs'), 'damaged');
    await writeFile(path.join(versionHome, 'runtime.json'), JSON.stringify({ version: VERSION, protocolVersion: LOCAL_PROTOCOL_VERSION - 1, hashes: {} }));

    const repairs = await Promise.all(Array.from({ length: 4 }, () => installRuntimeVersion({ sourceVersionHome, runtimeHome, version: VERSION })));
    assert.equal(new Set(repairs.map(result => result.versionHome)).size, 1);
    assert.equal(repairs[0].versionHome, versionHome);
    assert.equal(await readFile(path.join(versionHome, 'daemon.cjs'), 'utf8'), originalDaemon);
    const marker = JSON.parse(await readFile(path.join(versionHome, 'runtime.json'), 'utf8'));
    assert.equal(marker.protocolVersion, LOCAL_PROTOCOL_VERSION);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a same-version rebuilt runtime is installed but never replaces a running daemon', { timeout: 60000 }, async () => {
  await access(path.join(sourceVersionHome, 'daemon.cjs'));
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-build-switch-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  try {
    const sourceA = await fixture(root, 'build-a');
    const sourceB = await fixture(root, 'build-b', 'different build');
    const first = await ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome: sourceA, version: VERSION });
    const second = await ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome: sourceB, version: VERSION });
    // Build ids cannot be ordered, so an equal version always keeps the daemon
    // that is already serving; the page reports the drift and the rebuilt
    // runtime stays installed for a later explicit switch.
    assert.equal(second.buildId, first.buildId, 'the running build must not be replaced by another build of the same version');
    assert.equal(second.pid, first.pid);
    assert.equal(second.relation, 'build-drift');
    const status = await localServiceStatus({ dataHome, runtimeHome });
    assert.equal(status.pid, first.pid);
    assert.equal(status.buildId, first.buildId);
    const installed = installedBuilds(runtimeHome).map(build => build.buildId);
    assert.ok(installed.includes(first.buildId));
  } finally {
    await stopLocalDaemon({ dataHome, runtimeHome, allowActiveUiSessions: true }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('an incomplete runtime source fails closed and releases the start lock', { timeout: 30000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-install-incomplete-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const empty = path.join(root, 'empty');
  await mkdir(empty, { recursive: true });
  try {
    await assert.rejects(ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome: empty, version: VERSION, timeoutMs: 5_000 }), error => error.code === 'RUNTIME_ASSETS_INVALID');
    await assert.rejects(access(path.join(runtimeHome, 'start.lock')), { code: 'ENOENT' });
    await assert.rejects(access(path.join(runtimeHome, 'endpoint.json')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
