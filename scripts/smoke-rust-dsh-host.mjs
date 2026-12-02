import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TOOL_NAMES } from '../packages/agent-contract/src/index.js';

// Destructive only to the fresh temporary directory created here. This runs an
// installed DSH host; it never points that host at the user's DSH_HOME.
const root = path.resolve(import.meta.dirname, '..');
const dsh = process.env.COSPACE_DSH_CLI || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const temporary = mkdtempSync(path.join(tmpdir(), 'cospace-dsh-host-'));
const dshHome = path.join(temporary, 'dsh');
const profile = path.join(dshHome, 'profiles/rust-probe');
const marker = path.join(temporary, 'probe.json');
const nodePath = process.env.COSPACE_DSH_NODE_DIR;
const packageManagerPath = process.env.COSPACE_DSH_PNPM_DIR;
const env = { HOME: temporary, DSH_HOME: dshHome, TMPDIR: temporary, PATH: [nodePath, packageManagerPath, '/usr/bin', '/bin'].filter(Boolean).join(path.delimiter), LANG: 'en_US.UTF-8', OTEL_SDK_DISABLED: 'true', COSPACE_SMOKE_MARKER: marker };
let child;
try {
  const initialize = spawnSync(dsh, ['--profile', 'rust-probe', '--from-default-profile', 'web', '--dump-config'], { env, cwd: root, encoding: 'utf8', timeout: 20000 });
  if (initialize.error || initialize.status !== 0) throw new Error(`Cannot initialize isolated DSH profile: ${initialize.error?.message || initialize.stderr}`);
  const packageBuild = path.join(root, 'dist/dsh-plugin');
  if (!existsSync(path.join(packageBuild, 'index.js'))) throw new Error('Build the production DSH package first with npm run build:dsh.');
  const pack = spawnSync('npm', ['pack', packageBuild, '--pack-destination', temporary], { env: process.env, cwd: root, encoding: 'utf8', timeout: 120000 });
  if (pack.error || pack.status !== 0) throw new Error(`Cannot pack production plugin: ${pack.error?.message || pack.stderr}`);
  const tarball = path.join(temporary, pack.stdout.trim().split('\n').at(-1));
  const install = spawnSync(dsh, ['plugin', '--profile', 'rust-probe', 'add', tarball], { env, cwd: root, encoding: 'utf8', timeout: 120000 });
  if (install.error || install.status !== 0) throw new Error(`Cannot install production plugin through DSH: ${install.error?.message || install.stderr}`);
  const plugin = path.join(profile, 'node_modules/dsh-plugin-space');
  const probe = path.join(profile, 'node_modules/cospace-host-probe');
  mkdirSync(probe, { recursive: true });
  writeFileSync(path.join(probe, 'package.json'), JSON.stringify({ name: 'cospace-host-probe', type: 'module', exports: './index.js' }));
  writeFileSync(path.join(probe, 'index.js'), `import { writeFileSync } from 'node:fs';\nexport const inject=['tools'];\nexport function apply(ctx){const timer=setInterval(async()=>{const names=${JSON.stringify(TOOL_NAMES)};if(!names.every(name=>ctx.tools.get(name)))return;clearInterval(timer);try{const created=await ctx.tools.get('space_document_create').execute({text:'# Host smoke',operationId:'host-smoke'});const proposal=await ctx.tools.get('space_suggest').execute({docId:created.reference,baseVersion:0,from:2,to:6,expected:'Host',replacement:'Native',operationId:'host-proposal'});const read=await ctx.tools.get('space_document_read').execute({id:created.reference});writeFileSync(process.env.COSPACE_SMOKE_MARKER,JSON.stringify({names:names.length,content:read.content,id:created.id,suggestionId:proposal.suggestion.id}));}catch(error){writeFileSync(process.env.COSPACE_SMOKE_MARKER,JSON.stringify({error:String(error)}));}},100);timer.unref();return()=>clearInterval(timer);}\n`);
  const manifestPath = path.join(profile, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath));
  manifest.dependencies['cospace-host-probe'] = 'file:./node_modules/cospace-host-probe';
  manifest.dsh.profile.bundles.push('dsh-plugin-space');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(path.join(profile, 'cordis.patch.yml'), "- insert:\n    - id: cospace-host-probe\n      name: cospace-host-probe\n");
  const hostVersion = spawnSync(dsh, ['--version'], { env, encoding: 'utf8' });
  if (hostVersion.error || hostVersion.status !== 0) throw new Error('Cannot determine installed DSH version');
  if (process.env.COSPACE_DSH_ALLOW_INCOMPATIBLE === '1') {
    // Explicitly limited to this disposable profile, never the user's host.
    const pluginVersion = JSON.parse(readFileSync(path.join(plugin, 'package.json'))).version;
    const exemption = spawnSync(dsh, ['plugin', '--profile', 'rust-probe', 'allow-version', `dsh-plugin-space@${pluginVersion}`, '--dsh-version', hostVersion.stdout.trim(), '--accept-risk'], { env, encoding: 'utf8' });
    if (exemption.error || exemption.status !== 0) throw new Error(`Cannot grant temporary compatibility exemption: ${exemption.error?.message || exemption.stderr}`);
  }
  let log = '';
  child = spawn(dsh, ['--profile', 'rust-probe', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
    env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32',
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log = (log + chunk.toString()).slice(-20000); });
  const deadline = Date.now() + 30000;
  while (!existsSync(marker) && child.exitCode === null && child.signalCode === null && Date.now() < deadline) await delay(100);
  if (!existsSync(marker)) {
    const diagnostic = log.split('\n').filter(line => /error|incompatible|skipping|failed/i.test(line)).map(line => line.replace(/https?:\/\/\S+/g, '[redacted-url]').replace(/token=[^\s&]+/gi, 'token=[redacted]')).slice(-12).join('\n');
    throw new Error(`Isolated DSH host did not complete the probe (status ${child.exitCode}): ${diagnostic}`);
  }
  const result = JSON.parse(readFileSync(marker));
  assert.equal(result.error, undefined);
  assert.equal(result.names, TOOL_NAMES.length);
  assert.equal(result.content, '# Host smoke');
  assert.ok(existsSync(path.join(dshHome, 'space/review.sqlite')));
  while (!/dsh web: (http:\/\/[^\s]+)/.test(log) && child.exitCode === null && Date.now() < deadline) await delay(100);
  const launch = /dsh web: (http:\/\/[^\s]+)/.exec(log)?.[1];
  assert.ok(launch, 'isolated web host did not publish its launch URL');
  const origin = new URL(launch).origin;
  const headers = { 'content-type': 'application/json' };
  const body = JSON.stringify({ method: 'listDocuments' });
  const unauthorized = await fetch(`${origin}/cospace-api`, { method: 'POST', headers, body, signal: AbortSignal.timeout(5000) });
  assert.ok([401, 403].includes(unauthorized.status), `unauthenticated request returned ${unauthorized.status}`);
  const exchange = await fetch(launch, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
  assert.equal(exchange.status, 303);
  const cookie = exchange.headers.get('set-cookie')?.split(';', 1)[0];
  assert.ok(cookie, 'isolated host did not issue a browser credential');
  const admitted = await fetch(`${origin}/cospace-api`, { method: 'POST', headers: { ...headers, cookie }, body, signal: AbortSignal.timeout(5000) });
  assert.equal(admitted.status, 200);
  const documents = (await admitted.json()).result;
  assert.ok(documents.some(document => document.title === 'Host smoke'));
  const decision = await fetch(`${origin}/cospace-api`, { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify({ method: 'decide', args: { docId: result.id, suggestionId: result.suggestionId, decision: 'accept', operationId: 'host-accept' } }), signal: AbortSignal.timeout(5000) });
  assert.equal(decision.status, 200);
  const read = await fetch(`${origin}/cospace-api`, { method: 'POST', headers: { ...headers, cookie }, body: JSON.stringify({ method: 'readDocument', args: { docId: result.id } }), signal: AbortSignal.timeout(5000) });
  assert.equal(read.status, 200); assert.equal((await read.json()).result.content, '# Native smoke');
  const crossOrigin = await fetch(`${origin}/cospace-api`, { method: 'POST', headers: { ...headers, cookie, origin: 'https://untrusted.example' }, body, signal: AbortSignal.timeout(5000) });
  assert.equal(crossOrigin.status, 403);
  console.log(`Isolated DSH ${hostVersion.stdout.trim()} host registered ${result.names} tools, reviewed a document through the shared core, and enforced HTTP admission.`);
} finally {
  if (child?.pid) {
    if (process.platform === 'win32') {
      if (child.exitCode === null && child.signalCode === null) {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      }
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(3000)]);
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    }
  }
  rmSync(temporary, { recursive: true, force: true });
}
