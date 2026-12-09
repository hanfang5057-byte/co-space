#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { copyFile, mkdir, chmod, readFile, writeFile, rm, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NATIVE_HOST_NAME } from '../native-host-config.ts';
import { inspectSkillInstall, installSkill, uninstallManagedSkill } from '../skill-lifecycle.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const command = process.argv[2] || 'help';
const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const registration = () => {
  if (process.platform === 'linux')
    return path.join(os.homedir(), '.config/google-chrome/NativeMessagingHosts');
  if (process.platform === 'darwin')
    return path.join(
      os.homedir(),
      'Library/Application Support/Google/Chrome/NativeMessagingHosts',
    );
  if (process.platform === 'win32')
    throw new Error('Windows Native Messaging registration is not supported yet.');
  throw new Error(`Unsupported platform: ${process.platform}`);
};
const hostHome = path.join(os.homedir(), '.cospace-browser-bridge', 'native-host');
const workBuddySkillDirectory = path.join(os.homedir(), '.workbuddy/skills/cospace-review');
const skillFile = path.join(root, 'dist/skills/cospace-review/SKILL.md');

async function skillContent(): Promise<string> {
  return readFile(skillFile, 'utf8');
}

function parseSkillDirectory(args: string[]): string {
  if (args.length === 2 && args[0] === '--agent' && args[1] === 'workbuddy')
    return workBuddySkillDirectory;
  if (args.length === 2 && args[0] === '--path' && path.isAbsolute(args[1] || ''))
    return path.resolve(args[1] || '');
  throw new Error(
    'Usage: install-skill --agent workbuddy | install-skill --path <absolute skill directory>',
  );
}

async function installHost(extensionId: string): Promise<void> {
  if (!EXTENSION_ID_PATTERN.test(extensionId || ''))
    throw new Error('Usage: cospace-agent-space install-host <Chrome extension ID>');
  const manifestDir = registration();
  await mkdir(manifestDir, { recursive: true, mode: 0o700 });
  await mkdir(hostHome, { recursive: true, mode: 0o700 });
  await chmod(hostHome, 0o700);
  const hostFile = path.join(hostHome, 'host.mts');
  await copyFile(path.join(root, 'dist/native-host/host.mjs'), hostFile);
  const launcher = path.join(hostHome, 'host');
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(
    launcher,
    `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(hostFile)} "$@"\n`,
    { mode: 0o700 },
  );
  await chmod(launcher, 0o700);
  const manifest = {
    name: NATIVE_HOST_NAME,
    description: 'CoSpace browser review bridge',
    path: launcher,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
  const manifestPath = path.join(manifestDir, `${NATIVE_HOST_NAME}.json`);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  await chmod(manifestPath, 0o600);
  console.log(
    `Installed Native Messaging Host for ${extensionId}. Reload CoSpace in chrome://extensions and check the bridge in extension settings.`,
  );
}

async function uninstallHost() {
  const manifestPath = path.join(registration(), `${NATIVE_HOST_NAME}.json`);
  let owned = false;
  try {
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    if (manifest.name === NATIVE_HOST_NAME && manifest.path?.startsWith(hostHome)) owned = true;
  } catch {}
  if (owned) await rm(manifestPath, { force: true });
  await rm(hostHome, { recursive: true, force: true });
  console.log(
    owned
      ? 'Removed the CoSpace Native Messaging Host registration and runtime. Browser review data was not changed.'
      : 'Removed the CoSpace Native Messaging Host runtime. No matching registration was found. Browser review data was not changed.',
  );
}

async function doctor() {
  let installed = false;
  let origin = 'unknown';
  try {
    const manifest = JSON.parse(
      await readFile(path.join(registration(), `${NATIVE_HOST_NAME}.json`), 'utf8'),
    );
    installed = manifest.name === NATIVE_HOST_NAME && manifest.path === path.join(hostHome, 'host');
    origin = manifest.allowed_origins?.[0] || origin;
  } catch {}
  const runtimeExists = await access(path.join(hostHome, 'host.mts')).then(
    () => true,
    () => false,
  );
  const skillState = await inspectSkillInstall(workBuddySkillDirectory, await skillContent());
  console.log(
    JSON.stringify(
      {
        platform: process.platform,
        node: process.version,
        hostRegistered: installed,
        extensionOrigin: origin,
        hostRuntimePresent: runtimeExists,
        workBuddySkill: skillState,
      },
      null,
      2,
    ),
  );
  if (!installed || !runtimeExists) process.exitCode = 1;
}

if (command === 'mcp') {
  const child = spawn(process.execPath, [path.join(root, 'dist/mcp-entry.mjs')], {
    stdio: 'inherit',
    env: process.env,
  });
  process.once('SIGINT', () => child.kill('SIGINT'));
  process.once('SIGTERM', () => child.kill('SIGTERM'));
  child.once('exit', (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
} else if (command === 'install-host') {
  const extensionId = process.argv[3];
  if (!extensionId)
    throw new Error('Usage: cospace-agent-space install-host <Chrome extension ID>');
  await installHost(extensionId);
} else if (command === 'uninstall-host') await uninstallHost();
else if (command === 'install-skill' || command === 'update-skill') {
  const directory = parseSkillDirectory(process.argv.slice(3));
  const result = await installSkill(directory, await skillContent());
  console.log(`CoSpace skill ${result} in ${directory}. Restart the Agent to reload it.`);
} else if (command === 'uninstall-skill') {
  const directory = parseSkillDirectory(process.argv.slice(3));
  const removed = await uninstallManagedSkill(directory);
  console.log(
    removed
      ? `Removed the unchanged CoSpace skill from ${directory}.`
      : 'No unchanged CoSpace-managed skill was found; existing files were left untouched.',
  );
} else if (command === 'show-skill') {
  process.stdout.write(await skillContent());
} else if (command === 'doctor') await doctor();
else {
  console.log(
    'CoSpace MCP Companion\n\nCommands:\n  cospace-agent-space mcp\n  cospace-agent-space install-host <extension-id>\n  cospace-agent-space uninstall-host\n  cospace-agent-space install-skill --agent workbuddy\n  cospace-agent-space install-skill --path <absolute skill directory>\n  cospace-agent-space uninstall-skill --agent workbuddy\n  cospace-agent-space show-skill\n  cospace-agent-space doctor',
  );
  if (command !== 'help' && command !== '--help' && command !== '-h') process.exitCode = 2;
}
