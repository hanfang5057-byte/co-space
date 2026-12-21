// node scripts/rehearse-native-install.mts <browser-companion mirror> <rendered installer> <previous stable version> <previous rendered installer>
// Use trusted release bytes only. Windows requires a fresh disposable GitHub-hosted runner.
import { spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { assertCompanionVersion, readCompanionArchiveBinary } from './build-companion-assets.mts';

class ProbeError extends Error {}
function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new ProbeError(code);
}
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const win = process.platform === 'win32';
const mac = process.platform === 'darwin';
const platform = (win ? 'windows' : process.platform) + '-' + process.arch;
const archive = 'cospace-companion-' + platform + (win ? '.zip' : '.tar.gz');
const binary = 'cospace-companion' + (win ? '.exe' : '');
const skill = 'skills/cospace-review/SKILL.md';
const id = 'a'.repeat(32);
const host = 'com.cospace.review_bridge';

export function verifyNativeEntry(
  entry: string,
  expected: Uint8Array,
  manifests: readonly string[],
  version: string,
  env: NodeJS.ProcessEnv,
) {
  check(digest(readFileSync(entry)) === digest(expected), 'entry differs from archive');
  for (const file of manifests) {
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    check(
      manifest.name === host &&
        manifest.type === 'stdio' &&
        Array.isArray(manifest.allowed_origins) &&
        manifest.allowed_origins.includes('chrome-extension://' + id + '/') &&
        realpathSync(manifest.path) === realpathSync(entry),
      'registration mismatch',
    );
  }
  const init = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'native-probe', version: '1' },
      capabilities: {},
    },
  };
  const result = spawnSync(entry, ['mcp'], {
    env,
    input: JSON.stringify(init) + '\n',
    encoding: 'utf8',
    timeout: 10000,
  });
  check(
    result.status === 0 &&
      result.stdout.trim() !== '' &&
      JSON.parse(result.stdout)?.result?.serverInfo?.version === version,
    'MCP initialization failed',
  );
}

async function main() {
  const [, , directory, script, previous, previousScript] = process.argv;
  check(directory, 'mirror required');
  const pointer = readFileSync(join(directory, 'latest.txt'), 'utf8');
  const latest = pointer.trim();
  try {
    assertCompanionVersion(latest);
    check(pointer === latest + '\n', 'pointer');
  } catch {
    throw new ProbeError('invalid stable pointer');
  }
  check(script && previous, 'script and previous required');
  check(previousScript, 'previous installer required');
  assertCompanionVersion(previous);
  check(latest.localeCompare(previous, 'en', { numeric: true }) > 0, 'previous release required');
  check(win || mac || process.platform === 'linux', 'unsupported platform');
  if (win)
    check(
      process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted',
      'disposable runner required',
    );
  const previousPath = resolve(previousScript);
  const previousInstaller = readFileSync(previousPath);
  const installer = readFileSync(script);
  const scriptPath = resolve(script);
  check(
    [installer, previousInstaller].every(
      (installer) =>
        !installer.toString().includes('__COSPACE_INSTALL_PINS__') &&
        installer.toString().split('__COSPACE_SITE_BASE__').length <= 2,
    ),
    'rendered installer required',
  );
  const commit = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  check(/^[a-f0-9]{40}$/.test(commit), 'missing commit');
  const files = new Map<string, Buffer>();
  const prefix = '/downloads/browser-companion/';
  files.set(prefix + 'latest.txt', Buffer.from(pointer));
  for (const version of [previous, latest]) {
    for (const name of [archive, archive + '.sha256', skill, skill + '.sha256']) {
      files.set(prefix + version + '/' + name, readFileSync(join(directory, version, name)));
    }
  }
  let fault = 'none';
  const server = createServer((request, response) => {
    const name = request.url ?? '';
    const content = files.get(name);
    if (!content || (fault === 'download' && name.endsWith(archive))) {
      response.writeHead(404).end();
      return;
    }
    response.end(
      fault === 'digest' && name.endsWith(archive)
        ? Buffer.concat([content, Buffer.of(0)])
        : content,
    );
  });
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'native-')));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    check(address && typeof address === 'object', 'mirror unavailable');
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: home,
      APPDATA: home,
      XDG_DATA_HOME: home,
      XDG_CONFIG_HOME: home,
      XDG_RUNTIME_DIR: home,
      COSPACE_SITE_BASE: 'http://127.0.0.1:' + address.port,
      NO_PROXY: '127.0.0.1',
      no_proxy: '127.0.0.1',
    };
    mkdirSync(join(home, '.agents'));
    const root = join(
      home,
      win ? 'CoSpace/companion' : mac ? '.cospace-companion' : 'cospace-companion',
    );
    const entry = join(root, 'bin', binary);
    const manifests = (
      win
        ? ['CoSpace']
        : mac
          ? [
              'Library/Application Support/Google/Chrome',
              'Library/Application Support/Microsoft Edge',
            ]
          : ['google-chrome', 'microsoft-edge']
    ).map((folder) => join(home, folder, 'NativeMessagingHosts', host + '.json'));
    const keys = ['Google/Chrome', 'Microsoft/Edge'].map((browser) =>
      ('HKCU/Software/' + browser + '/NativeMessagingHosts/' + host).replaceAll('/', '\\'),
    );
    const registry = (key: string) =>
      spawnSync('reg.exe', ['query', key, '/ve'], { env, encoding: 'utf8' });
    function checkRegistryEmpty() {
      if (!win) return;
      const script = String.raw`
        $ErrorActionPreference = 'Stop'
        foreach($browser in @('Google\Chrome','Microsoft\Edge','BraveSoftware\Brave-Browser','Chromium')){
          if ([Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Software\$browser\NativeMessagingHosts\com.cospace.review_bridge")) { exit 1 }
        }`;
      check(
        spawnSync('powershell.exe', ['-NoProfile', '-Command', script], { env }).status === 0,
        'registry not empty or unreadable',
      );
    }
    checkRegistryEmpty();
    async function run(version: string, fail = false, pause = false) {
      const args = version
        ? win
          ? ['-Browser', 'chrome,edge', '-ExtensionId', id]
          : ['--browser', 'chrome,edge', '--extension-id', id]
        : [win ? '-Uninstall' : '--uninstall'];
      if (version === previous) args.push(win ? '-Version' : '--version', previous);
      const child = spawn(
        win ? 'powershell.exe' : 'sh',
        [
          ...(win ? ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] : []),
          version === previous ? previousPath : scriptPath,
          ...args,
        ],
        {
          env: pause ? { ...env, PROBE_ENTRY: entry, PATH: home + ':' + process.env.PATH } : env,
          cwd: home,
          timeout: 90000,
        },
      );
      child.stdin.end();
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += String(chunk);
      });
      let locked = false;
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        if (chunk.includes('already running')) locked = true;
      });
      const [status] = await once(child, 'close');
      check(
        status === (fail ? 1 : 0),
        'unexpected installer result ' + fault + ' ' + (version || 'uninstall'),
      );
      if (fail || !version) return locked;
      check(
        output.includes('install-host') && output.includes('doctor') && output.includes('mcp'),
        'missing configuration guidance',
      );
      const bytes = files.get(prefix + version + '/' + archive)!;
      const expected = readCompanionArchiveBinary(bytes, {
        binary,
        file: archive,
        format: win ? 'zip' : 'tar.gz',
      });
      check(
        digest(readFileSync(join(home, '.agents', skill))) ===
          digest(files.get(prefix + version + '/' + skill)!),
        'skill mismatch',
      );
      if (win)
        for (const key of keys)
          check(registry(key).stdout.includes(manifests[0]!), 'registry mismatch');
      verifyNativeEntry(entry, expected, manifests, version, env);
      console.log(
        JSON.stringify({
          version,
          platform,
          archive: digest(bytes),
          browsers: ['chrome', 'edge'],
          mcp: true,
        }),
      );
    }
    for (fault of ['download', 'digest']) {
      await run(latest, true);
      check(!existsSync(entry), 'entry leaked');
    }
    fault = 'conflict';
    const conflict = manifests[0]!;
    mkdirSync(dirname(conflict), { recursive: true });
    writeFileSync(conflict, 'unmanaged');
    if (!win) {
      // Hold A after the real atomic rename, immediately before install-host.
      // Only the timing of mv changes. Both registrations use the candidate bytes.
      writeFileSync(
        join(home, 'mv'),
        `#!/bin/sh
/bin/mv "$@" || exit 1
if [ "$3" = "$PROBE_ENTRY" ]; then
 touch "$HOME/ready"
 for n in $(seq 1 300); do
   [ ! -f "$HOME/release" ] || exit 0
   sleep 0.1
 done
 exit 1
fi
`,
        { mode: 0o700 },
      );
      const first = run(latest, true, true).catch(() => null);
      try {
        for (let i = 0; i < 200 && !existsSync(join(home, 'ready')); i++) await delay(50);
        check(existsSync(join(home, 'ready')), 'registration timing unavailable');
        check(await run(previous, true), 'concurrent installer was not locked out');
      } finally {
        writeFileSync(join(home, 'release'), '');
        check((await first) === false && !existsSync(entry), 'registration rollback failed');
      }
    } else await run(latest, true);
    check(
      !existsSync(entry) && readFileSync(conflict, 'utf8') === 'unmanaged',
      'conflict rollback failed',
    );
    rmSync(conflict);
    fault = 'none';
    await run(previous);
    await run(previous);
    await run(latest);
    await run('');
    check(
      !existsSync(entry) && manifests.every((file) => !existsSync(file)),
      'uninstall incomplete',
    );
    checkRegistryEmpty();
    await run(latest);
    if (win) {
      const key = keys[0]!;
      const installedManifest = readFileSync(conflict);
      const bytes = files.get(prefix + latest + '/' + archive)!;
      const expected = readCompanionArchiveBinary(bytes, { binary, file: archive, format: 'zip' });
      function verifyRetained(scenario: 'extra-value' | 'subkey' | 'read-denied') {
        // Edge may have been removed independently. Chrome must retain a working shared host.
        check(
          registry(key).stdout.includes(conflict) &&
            installedManifest.equals(readFileSync(conflict)),
          'retained registration changed',
        );
        verifyNativeEntry(entry, expected, manifests, latest, env);
        console.log(
          JSON.stringify({ scenario, version: latest, platform, browsers: ['chrome'], mcp: true }),
        );
      }
      const subkey = key + '\\probe';
      for (const child of [false, true]) {
        const target = child ? subkey : key;
        const reg = (...args: string[]) => spawnSync('reg.exe', args, { env, encoding: 'utf8' });
        check(
          reg('add', target, '/v', 'probe', '/d', 'untouched', '/f').status === 0,
          'registry setup failed',
        );
        await run('', true);
        check(
          reg('query', target, '/v', 'probe').stdout.includes('untouched'),
          'foreign registration lost',
        );
        verifyRetained(child ? 'subkey' : 'extra-value');
        check(
          reg('delete', target, ...(child ? [] : ['/v', 'probe']), '/f').status === 0,
          'registry fixture cleanup failed',
        );
        await run(latest);
      }
      // Keep the ACL handle open so restoration does not require reopening the denied key.
      const denied = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          String.raw`
        $ErrorActionPreference='Stop'
        trap {exit (100 + $_.InvocationInfo.ScriptLineNumber)}
        $key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Google\Chrome\NativeMessagingHosts\com.cospace.review_bridge',[Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree,[System.Security.AccessControl.RegistryRights]::FullControl)
        $original=$key.GetAccessControl().GetSecurityDescriptorBinaryForm()
        $acl=$key.GetAccessControl()
        $acl.AddAccessRule([System.Security.AccessControl.RegistryAccessRule]::new([System.Security.Principal.WindowsIdentity]::GetCurrent().User,'QueryValues','Deny'))
        try {
          $key.SetAccessControl($acl)
          $ErrorActionPreference='Continue'
          reg.exe query 'HKCU\Software\Google\Chrome\NativeMessagingHosts\com.cospace.review_bridge' /ve 2>$null
          $ErrorActionPreference='Stop'
          if ($LASTEXITCODE -eq 0) { exit 2 }
          powershell.exe -NoProfile -ExecutionPolicy Bypass -File $env:PROBE_SCRIPT -Uninstall
          if ($LASTEXITCODE -ne 1) { exit 3 }
        } finally {
          $acl.SetSecurityDescriptorBinaryForm($original,[System.Security.AccessControl.AccessControlSections]::Access)
          $key.SetAccessControl($acl)
          $key.Dispose()
        }
        exit 0
      `,
        ],
        { env: { ...env, PROBE_SCRIPT: scriptPath }, timeout: 90000 },
      );
      check(
        denied.status === 0,
        'registry read-denial exercise failed (' + String(denied.status) + ')',
      );
      verifyRetained('read-denied');
    }
    await run('');
    checkRegistryEmpty();
    console.log(
      JSON.stringify({
        commit,
        platform,
        installer: digest(installer),
        previousInstaller: digest(previousInstaller),
        passed: true,
      }),
    );
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error: unknown) => {
    console.error(error instanceof ProbeError ? error.message : 'native rehearsal failed');
    process.exitCode = 1;
  });
