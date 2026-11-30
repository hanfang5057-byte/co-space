import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { access, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(appDir, '../..');
const require = createRequire(import.meta.url);

export async function resolveBuildEnvironment() {
  const majorNodeVersion = Number(process.versions.node.split('.')[0]);
  if (majorNodeVersion < 24) {
    throw new Error(`Desktop builds require Node.js 24 or later (found ${process.versions.node}).`);
  }

  let tauriCli;
  try {
    tauriCli = require.resolve('@tauri-apps/cli/tauri.js');
  } catch {
    throw new Error('Tauri CLI is missing. From the repository root run `npm ci` (include development dependencies), then retry.');
  }

  const env = await resolveRustEnvironment();
  assertCommand('Tauri CLI', process.execPath, [tauriCli, '--version'], env,
    'Tauri CLI could not start. From the repository root run `npm ci` and retry.');
  assertCommand('Cargo metadata', 'cargo', [
    'metadata', '--no-deps', '--format-version', '1',
    '--manifest-path', path.join(appDir, 'src-tauri/Cargo.toml'),
  ], env, 'Cargo could not read the Desktop Rust workspace. Check the Rust toolchain and Cargo manifests.');

  if (process.platform === 'darwin') {
    assertCommand('Xcode Command Line Tools', 'xcode-select', ['-p'], env,
      'Xcode Command Line Tools are required. Install them with `xcode-select --install`.');
    assertCommand('macOS SDK', 'xcrun', ['--sdk', 'macosx', '--show-sdk-path'], env,
      'The macOS SDK is unavailable. Install or select Xcode Command Line Tools.');
  }

  const cargoVersion = commandOutput('cargo', ['--version'], env);
  const rustcVersion = commandOutput('rustc', ['--version'], env);
  console.log(`Desktop build prerequisites ready: Node.js ${process.versions.node}, ${cargoVersion}, ${rustcVersion}.`);
  return { env, tauriCli };
}

async function resolveRustEnvironment() {
  const env = { ...process.env };
  const home = os.homedir();
  const rustInstallHint = process.platform === 'win32'
    ? 'Install Rust with rustup, then reopen the terminal so its PATH update takes effect.'
    : 'Install Rust with rustup, then reopen the terminal or run `source "$HOME/.cargo/env"`.';
  const pathEntries = (env.PATH || '').split(path.delimiter).filter(Boolean);
  const cargoHomes = [env.CARGO_HOME, path.join(home, '.cargo'), path.join(os.tmpdir(), 'cospace-cargo')].filter(Boolean);
  const rustupHomes = [env.RUSTUP_HOME, path.join(home, '.rustup'), path.join(os.tmpdir(), 'cospace-rustup')].filter(Boolean);
  const rustBinDirs = [];
  let discoveredRustupHome;

  for (const rustupHome of [...new Set(rustupHomes)]) {
    let toolchains = [];
    try { toolchains = await readdir(path.join(rustupHome, 'toolchains')); } catch {}
    toolchains.sort((left, right) => Number(right.startsWith('stable')) - Number(left.startsWith('stable')));
    for (const toolchain of toolchains) {
      const bin = path.join(rustupHome, 'toolchains', toolchain, 'bin');
      if (await isExecutable(path.join(bin, 'cargo')) && await isExecutable(path.join(bin, 'rustc'))) {
        rustBinDirs.push(bin);
        discoveredRustupHome ||= rustupHome;
      }
    }
  }

  for (const cargoHome of [...new Set(cargoHomes)]) {
    const bin = path.join(cargoHome, 'bin');
    if (await isExecutable(path.join(bin, 'cargo'))) rustBinDirs.push(bin);
  }

  env.PATH = [...new Set([...rustBinDirs, ...pathEntries])].join(path.delimiter);
  if (!env.CARGO_HOME) {
    const cachedCargoHome = cargoHomes.find(homePath => homePath !== path.join(home, '.cargo')
      && pathEntries.every(entry => !entry.startsWith(path.join(homePath, 'bin'))));
    if (cachedCargoHome && await isExecutable(path.join(cachedCargoHome, 'bin', 'cargo'))) env.CARGO_HOME = cachedCargoHome;
  }
  if (!env.RUSTUP_HOME && discoveredRustupHome) env.RUSTUP_HOME = discoveredRustupHome;

  assertCommand('Rust toolchain', 'cargo', ['--version'], env,
    `Rust toolchain is unavailable to this process. ${rustInstallHint}`);
  assertCommand('Rust compiler', 'rustc', ['--version'], env,
    `Rust toolchain is unavailable to this process. ${rustInstallHint}`);
  return env;
}

function assertCommand(label, command, args, env, hint) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status === 0) return result;

  const detail = (result.stderr || result.stdout || result.error?.message || '').trim();
  throw new Error(`${label} preflight failed${detail ? `: ${detail}` : '.'} ${hint}`);
}

function commandOutput(command, args, env) {
  return assertCommand(`${command} --version`, command, args, env, 'Install the required toolchain and retry.')
    .stdout.trim();
}

async function isExecutable(file) {
  try { await access(file, 1); return true; } catch { return false; }
}
