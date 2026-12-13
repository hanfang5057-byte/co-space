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
// Use npm itself: this test drives `npx --prefer-online`, and a package-manager
// wrapper in `npm_execpath` (pnpm/yarn) does not implement that flag or the
// `pack --json` shape the test reads.
const npmCommand = [process.platform === 'win32' ? 'npm.cmd' : 'npm'];
interface NpmOptions {
  cwd?: string;
  encoding?: 'utf8';
  timeout?: number;
  env?: NodeJS.ProcessEnv;
}
const npmOptions = (options: NpmOptions) => ({
  ...options,
  ...(process.platform === 'win32' && !process.env.npm_execpath ? { shell: true } : {}),
});
const runNpmSync = (args: string[], options: NpmOptions): string =>
  execFileSync(npmCommand[0]!, [...npmCommand.slice(1), ...args], {
    ...npmOptions(options),
    encoding: 'utf8',
  });
const runNpm = (args: string[], options: NpmOptions) =>
  exec(npmCommand[0]!, [...npmCommand.slice(1), ...args], npmOptions(options));

test('npx --prefer-online refreshes cached latest metadata and runs the newly published version', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-prefer-online-'));
  const cache = path.join(root, 'cache');
  const name = 'cospace-online-cache-smoke';
  const packages = new Map();
  for (const version of ['1.0.0', '1.0.1']) {
    const directory = path.join(root, `package-${version}`);
    await writeFile(
      path.join(root, `package-${version}.json`),
      JSON.stringify({ name, version, type: 'commonjs', bin: { [name]: 'index.cjs' } }),
    );
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'package.json'),
      await readFile(path.join(root, `package-${version}.json`)),
    );
    const entry = path.join(directory, 'index.cjs');
    await writeFile(
      entry,
      `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(version)} + "\\n");\n`,
    );
    await chmod(entry, 0o755);
    const packed = runNpmSync(['pack', directory, '--json', '--pack-destination', root], {
      encoding: 'utf8',
    });
    // Older npm versions print a warning before the JSON payload.
    const jsonStart = packed.indexOf('[');
    if (jsonStart < 0) throw new Error('npm pack reported no JSON');
    const jsonEnd = packed.lastIndexOf(']');
    const reported: unknown = JSON.parse(packed.slice(jsonStart, jsonEnd + 1));
    const filename =
      Array.isArray(reported) && reported[0] && typeof reported[0] === 'object'
        ? (reported[0] as { filename?: unknown }).filename
        : undefined;
    if (typeof filename !== 'string') throw new Error('npm pack reported no filename');
    const tarball = await readFile(path.join(root, filename));
    packages.set(version, { tarball, shasum: createHash('sha1').update(tarball).digest('hex') });
  }

  let latest = '1.0.0';
  let server: ReturnType<typeof createServer> | undefined;
  const requests: string[] = [];
  try {
    server = createServer(async (req, res) => {
      const url = req.url ?? '';
      requests.push(`${req.method} ${url}`);
      const version = url.match(/-(1\.0\.\d+)\.tgz$/)?.[1];
      if (version && packages.has(version)) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(packages.get(version).tarball);
        return;
      }
      if (url.split('?')[0] === `/${name}`) {
        const versions = latest === '1.0.0' ? ['1.0.0'] : ['1.0.0', '1.0.1'];
        const etag = `"${latest}"`;
        res.setHeader('etag', etag);
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304);
          res.end();
          return;
        }
        const origin = `http://127.0.0.1:${(activeServer.address() as import('node:net').AddressInfo).port}`;
        const result = {
          _id: name,
          name,
          'dist-tags': { latest },
          versions: Object.fromEntries(
            versions.map((version) => [
              version,
              {
                name,
                version,
                bin: { [name]: 'index.cjs' },
                dist: {
                  tarball: `${origin}/${name}/-/${name}-${version}.tgz`,
                  shasum: packages.get(version).shasum,
                },
              },
            ]),
          ),
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const activeServer = server;
    if (!activeServer) throw new Error('registry server was not created');
    await new Promise<void>((resolve, reject) => {
      activeServer.once('error', reject);
      activeServer.listen(0, resolve);
    });
    const registry = `http://127.0.0.1:${(activeServer.address() as import('node:net').AddressInfo).port}`;
    const invoke = async () => {
      try {
        const { stdout } = await runNpm(
          [
            'exec',
            '--yes',
            '--prefer-online',
            '--no-audit',
            '--fetch-retries=0',
            '--fetch-timeout=8000',
            '--cache',
            cache,
            '--registry',
            registry,
            '--package',
            `${name}@latest`,
            '--',
            name,
          ],
          {
            cwd: root,
            encoding: 'utf8',
            timeout: 15_000,
            env: { ...process.env, NO_PROXY: '*', no_proxy: '*' },
          },
        );
        return String(stdout).trim();
      } catch (error) {
        throw new Error(`${String(error)}; registry requests: ${requests.join(', ')}`);
      }
    };
    assert.equal(await invoke(), '1.0.0');
    latest = '1.0.1';
    assert.equal(await invoke(), '1.0.1');
  } finally {
    if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
