import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const npmCommand = process.env.npm_execpath
  ? [process.execPath, process.env.npm_execpath]
  : [process.platform === 'win32' ? 'npm.cmd' : 'npm'];
const npmOptions = options => ({ ...options, ...(process.platform === 'win32' && !process.env.npm_execpath ? { shell: true } : {}) });
const runNpmSync = (args, options) => execFileSync(npmCommand[0], [...npmCommand.slice(1), ...args], npmOptions(options));
const runNpm = (args, options) => exec(npmCommand[0], [...npmCommand.slice(1), ...args], npmOptions(options));

test('npx --prefer-online refreshes cached latest metadata and runs the newly published version', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-prefer-online-'));
  const cache = path.join(root, 'cache');
  const name = 'cospace-online-cache-smoke';
  const packages = new Map();
  for (const version of ['1.0.0', '1.0.1']) {
    const directory = path.join(root, `package-${version}`);
    await writeFile(path.join(root, `package-${version}.json`), JSON.stringify({ name, version, type: 'commonjs', bin: { [name]: 'index.cjs' } }));
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'package.json'), await readFile(path.join(root, `package-${version}.json`)));
    const entry = path.join(directory, 'index.cjs');
    await writeFile(entry, `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(version)} + "\\n");\n`);
    await chmod(entry, 0o755);
    const packed = runNpmSync(['pack', directory, '--silent', '--pack-destination', root], { encoding: 'utf8' }).trim();
    const tarball = await readFile(path.join(root, packed));
    packages.set(version, { tarball, shasum: createHash('sha1').update(tarball).digest('hex') });
  }

  let latest = '1.0.0';
  let server;
  const requests = [];
  try {
    server = createServer(async (req, res) => {
      requests.push(`${req.method} ${req.url}`);
      const version = req.url.match(/-(1\.0\.\d+)\.tgz$/)?.[1];
      if (version && packages.has(version)) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(packages.get(version).tarball);
        return;
      }
      if (req.url.split('?')[0] === `/${name}`) {
        const versions = latest === '1.0.0' ? ['1.0.0'] : ['1.0.0', '1.0.1'];
        const etag = `"${latest}"`;
        res.setHeader('etag', etag);
        if (req.headers['if-none-match'] === etag) { res.writeHead(304); res.end(); return; }
        const origin = `http://127.0.0.1:${server.address().port}`;
        const result = {
          _id: name,
          name,
          'dist-tags': { latest },
          versions: Object.fromEntries(versions.map(version => [version, {
            name,
            version,
            bin: { [name]: 'index.cjs' },
            dist: { tarball: `${origin}/${name}/-/${name}-${version}.tgz`, shasum: packages.get(version).shasum },
          }])) ,
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      res.writeHead(404); res.end();
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const registry = `http://127.0.0.1:${server.address().port}`;
    const invoke = async () => {
      try {
        const { stdout } = await runNpm([
      'exec', '--yes', '--prefer-online', '--no-audit', '--fetch-retries=0', '--fetch-timeout=8000', '--cache', cache,
      '--registry', registry, '--package', `${name}@latest`, '--', name,
        ], { cwd: root, encoding: 'utf8', timeout: 15_000, env: { ...process.env, NO_PROXY: '*', no_proxy: '*' } });
        return stdout.trim();
      }
      catch (error) { throw new Error(`${error.message}; registry requests: ${requests.join(', ')}`); }
    };
    assert.equal(await invoke(), '1.0.0');
    latest = '1.0.1';
    assert.equal(await invoke(), '1.0.1');
  } finally {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
