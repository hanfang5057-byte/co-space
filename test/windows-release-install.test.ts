import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { zipSync } from 'fflate';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

interface InstallResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runInstaller(
  script: string,
  env: NodeJS.ProcessEnv,
  version: string,
): Promise<InstallResult> {
  return new Promise((resolve) => {
    const child = spawn(
      'pwsh',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        script,
        '-ExtensionId',
        'a'.repeat(32),
        '-Version',
        version,
      ],
      { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 },
    );
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once('close', (status) => resolve({ status, stdout, stderr }));
    child.once('error', (error) =>
      resolve({ status: null, stdout, stderr: stderr + error.message }),
    );
  });
}

test(
  'PowerShell installer accepts valid archives and rejects malformed ones without changing existing state',
  {
    skip:
      process.platform !== 'win32'
        ? 'Windows PowerShell installer regression'
        : spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).error
          ? 'pwsh is required'
          : false,
  },
  async (t) => {
    const sandbox = mkdtempSync(path.join(os.tmpdir(), 'cospace-win-archive-'));
    const downloads = path.join(sandbox, 'site/downloads/browser-companion');
    const home = path.join(sandbox, 'home');
    const localAppData = path.join(sandbox, 'localappdata');
    mkdirSync(downloads, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(localAppData, { recursive: true });
    const source = path.join(sandbox, 'stub.rs');
    const stub = path.join(sandbox, 'cospace-companion.exe');
    writeFileSync(source, 'fn main() { std::process::exit(0); }\n');
    const compile = spawnSync('rustc', [source, '-o', stub], { timeout: 60000 });
    assert.equal(compile.status, 0, `${compile.error?.message ?? ''}\n${compile.stderr}`);
    const stubBytes = new Uint8Array(readFileSync(stub));
    const archiveName = 'cospace-companion-windows-x64.zip';
    const pins: string[] = [];
    const writeVersion = (version: string, archive: Uint8Array, withSkill: boolean) => {
      pins.push(
        [
          version,
          archiveName,
          createHash('sha256').update(archive).digest('hex'),
          createHash('sha256').update('# CoSpace Skill\n').digest('hex'),
        ].join('|'),
      );
      const directory = path.join(downloads, version);
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, archiveName), archive);
      writeFileSync(
        path.join(directory, `${archiveName}.sha256`),
        `${createHash('sha256').update(archive).digest('hex')}  ${archiveName}\n`,
      );
      if (!withSkill) return;
      const skillDirectory = path.join(directory, 'skills/cospace-review');
      mkdirSync(skillDirectory, { recursive: true });
      const skill = Buffer.from('# CoSpace Skill\n');
      writeFileSync(path.join(skillDirectory, 'SKILL.md'), skill);
      writeFileSync(
        path.join(skillDirectory, 'SKILL.md.sha256'),
        `${createHash('sha256').update(skill).digest('hex')}  SKILL.md\n`,
      );
    };
    const mtime = new Date(1980, 0, 1);
    writeVersion(
      '1.2.3',
      zipSync({ 'cospace-companion.exe': [stubBytes, { mtime, os: 0, level: 9 }] }),
      true,
    );
    const invalid: [string, Uint8Array, RegExp][] = [
      [
        '1.2.4',
        zipSync({
          'cospace-companion.exe': [stubBytes, { mtime, os: 0, level: 9 }],
          'extra.txt': [new Uint8Array([1]), { mtime, os: 0, level: 9 }],
        }),
        /only cospace-companion\.exe/,
      ],
      [
        '1.2.5',
        zipSync({ 'other.exe': [stubBytes, { mtime, os: 0, level: 9 }] }, { mtime }),
        /only cospace-companion\.exe/,
      ],
      [
        '1.2.6',
        zipSync(
          {
            'cospace-companion.exe': [stubBytes, { mtime, os: 3, attrs: (0o120777 << 16) >>> 0 }],
          },
          { mtime },
        ),
        /regular file/,
      ],
      [
        '1.2.7',
        zipSync(
          { 'cospace-companion.exe': [new Uint8Array(), { mtime, os: 0, level: 9 }] },
          { mtime },
        ),
        /empty/,
      ],
      [
        '1.2.8',
        zipSync(
          { 'folder/cospace-companion.exe': [stubBytes, { mtime, os: 0, level: 9 }] },
          { mtime },
        ),
        /only cospace-companion\.exe/,
      ],
    ];
    for (const [version, archive] of invalid) writeVersion(version, archive, false);

    const server = createServer((request, response) => {
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      const prefix = '/downloads/browser-companion/';
      if (!pathname.startsWith(prefix)) {
        response.writeHead(404).end();
        return;
      }
      try {
        const relative = decodeURIComponent(pathname.slice(prefix.length));
        const file = path.resolve(downloads, relative);
        if (
          !file.startsWith(`${path.resolve(downloads)}${path.sep}`) ||
          !existsSync(file) ||
          !statSync(file).isFile()
        ) {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200).end(readFileSync(file));
      } catch {
        response.writeHead(404).end();
      }
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
      rmSync(sandbox, { recursive: true, force: true });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const env = {
      ...process.env,
      COSPACE_SITE_BASE: `http://127.0.0.1:${address.port}`,
      LOCALAPPDATA: localAppData,
      USERPROFILE: home,
      HOME: home,
    };
    const script = path.join(sandbox, 'install.ps1');
    writeFileSync(
      script,
      readFileSync(path.join(root, 'install/install.ps1'), 'utf8').replace(
        '__COSPACE_INSTALL_PINS__',
        pins.join('\n'),
      ),
    );
    const valid = await runInstaller(script, env, '1.2.3');
    assert.equal(valid.status, 0, `${valid.stdout}\n${valid.stderr}`);
    const installRoot = path.join(localAppData, 'CoSpace/companion');
    const target = path.join(installRoot, 'versions/1.2.3/cospace-companion.exe');
    const entry = path.join(installRoot, 'bin/cospace-companion.exe');
    const sentinel = path.join(sandbox, 'sentinel');
    writeFileSync(sentinel, 'keep');
    assert.deepEqual(readFileSync(target), Buffer.from(stubBytes));
    assert.deepEqual(readFileSync(entry), Buffer.from(stubBytes));
    const before = {
      target: readFileSync(target),
      entry: readFileSync(entry),
      sentinel: readFileSync(sentinel),
    };
    writeVersion('1.2.3', Buffer.from('replacement'), false);
    const replaced = await runInstaller(script, env, '1.2.3');
    assert.notEqual(replaced.status, 0);
    assert.match(replaced.stderr, /trusted installer manifest/);
    for (const [version, , error] of invalid) {
      const result = await runInstaller(script, env, version);
      assert.notEqual(result.status, 0, `${version}: ${result.stderr}`);
      assert.match(result.stderr, error, version);
      assert.equal(existsSync(path.join(installRoot, `versions/${version}`)), false, version);
      assert.deepEqual(readFileSync(target), before.target, version);
      assert.deepEqual(readFileSync(entry), before.entry, version);
      assert.deepEqual(readFileSync(sentinel), before.sentinel, version);
    }
  },
);
