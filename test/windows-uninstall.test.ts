import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test(
  'PowerShell uninstall preserves retry and shared installations',
  {
    skip: process.platform !== 'win32',
  },
  (t) => {
    const home = mkdtempSync(join(tmpdir(), 'cospace uninstall '));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const root = join(home, 'CoSpace', 'companion');
    const bin = join(root, 'bin');
    const executable = join(bin, 'cospace-companion.exe');
    mkdirSync(bin, { recursive: true });
    // Never invoke the real Companion against the runner's browser registrations.
    const source = join(home, 'stub.rs');
    writeFileSync(
      source,
      `
fn main() {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let expected = std::env::var("EXPECTED_ARGS").unwrap();
    if args.join(" ") != expected { std::process::exit(99); }
    println!("UNINSTALL_HOST_CALLED");
    std::process::exit(std::env::var("STUB_EXIT").unwrap().parse().unwrap());
}
`,
    );
    const build = spawnSync('rustc', [source, '-o', executable], { timeout: 60000 });
    assert.equal(build.status, 0);
    function uninstall(status: number, browser?: string) {
      const result = spawnSync(
        'pwsh',
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          'install/install.ps1',
          '-Uninstall',
          ...(browser ? ['-Browser', browser] : []),
        ],
        {
          encoding: 'utf8',
          timeout: 30000,
          env: {
            ...process.env,
            LOCALAPPDATA: home,
            STUB_EXIT: String(status),
            EXPECTED_ARGS: browser ? 'uninstall-host --browser ' + browser : 'uninstall-host',
          },
        },
      );
      assert.equal(result.status, status);
      assert.match(result.stdout, /^UNINSTALL_HOST_CALLED$/mu);
      assert.equal(existsSync(executable), Boolean(status || browser));
    }
    uninstall(7);
    uninstall(0, 'chrome');
    uninstall(0);
    assert.equal(existsSync(root), false);
  },
);
