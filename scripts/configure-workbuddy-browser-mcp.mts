import { createHash } from 'node:crypto';
import {
  constants,
  rmdir,
  access,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { cospaceReviewSkill } from '../packages/agent-contract/src/index.ts';
import {
  DEV_SESSION_ENV,
  ensureExtensionDevHome,
  extensionDevHomePath,
  extensionDevSessionPath,
  readActiveExtensionDevHome,
} from './lib/browser-extension-dev-session.mts';
import {
  debugHostManifest,
  extensionIdFromManifest,
  writeHostManifest,
} from './lib/browser-extension-dev-host.mts';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configPath = path.join(os.homedir(), '.workbuddy', 'mcp.json');
const serverName = 'cospace-browser-test';
const debugBinary = path.join(
  root,
  'apps/cospace-companion/target/release',
  process.platform === 'win32' ? 'cospace-companion.exe' : 'cospace-companion',
);
const extensionManifest = path.join(root, 'apps/browser-extension/manifest.json');
const sessionPath = extensionDevSessionPath(root);
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const backup = configPath + '.cospace-debug';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

async function switchWorkbuddy(launcher?: string) {
  const file = await lstat(configPath);
  if (!file.isFile()) throw new Error('Expected an existing regular WorkBuddy config.');
  const before = await readFile(configPath, 'utf8');
  let after: string;
  if (launcher) {
    const parsed: unknown = JSON.parse(before);
    if (!isRecord(parsed) || !isRecord(parsed.mcpServers) || serverName in parsed.mcpServers)
      throw new Error(
        `WorkBuddy already has ${serverName}; run \`--restore\` before rebinding it.`,
      );
    after =
      JSON.stringify(
        { ...parsed, mcpServers: { ...parsed.mcpServers, [serverName]: server(launcher) } },
        null,
        2,
      ) + '\n';
    await mkdir(backup, { mode: 0o700 });
    await writeFile(path.join(backup, 'original'), before, { flag: 'wx', mode: 0o600 });
    await writeFile(path.join(backup, 'hash'), digest(before) + digest(after), {
      flag: 'wx',
      mode: 0o600,
    });
  } else {
    if (!(await lstat(backup)).isDirectory()) throw new Error('Invalid backup directory.');
    after = await readFile(path.join(backup, 'original'), 'utf8');
    if ((await readFile(path.join(backup, 'hash'), 'utf8')) !== digest(after) + digest(before))
      throw new Error(
        'Config or backup changed. Merge manually from mcp.json.cospace-debug/original.',
      );
  }
  const temp = path.join(backup, 'next');
  await writeFile(temp, after, { flag: 'wx', mode: file.mode & 0o777 });
  if ((await readFile(configPath, 'utf8')) !== before)
    throw new Error('Concurrent edit. Config preserved.');
  await rename(temp, configPath);
  if (!launcher) {
    await rm(path.join(backup, 'original'));
    await rm(path.join(backup, 'hash'));
    await rmdir(backup);
  }
}

function server(command: string) {
  return { command, args: ['mcp', '--agent', 'workbuddy'] };
}

async function prepare(real: boolean) {
  if (!['darwin', 'linux'].includes(process.platform))
    throw new Error('Isolated development requires macOS or Linux.');
  await access(debugBinary, constants.X_OK);
  const id = extensionIdFromManifest(JSON.parse(await readFile(extensionManifest, 'utf8')));
  if (real) {
    const activeHome = await readActiveExtensionDevHome(root);
    if (!activeHome)
      throw new Error(
        'The development watcher is not ready; start `npm run dev:browser-extension` and retry.',
      );
    if (activeHome !== extensionDevHomePath(root))
      throw new Error(
        'The active development HOME belongs to another checkout session; restart the watcher and retry.',
      );
    const launcher = path.join(activeHome, 'companion');
    await access(launcher, constants.X_OK);
    await switchWorkbuddy(launcher);
    console.log(activeHome);
    return;
  }
  const home = await ensureExtensionDevHome(root);
  if (Buffer.byteLength(path.join(home, '.cospace-browser-bridge/dev/bridge.sock')) >= 104)
    throw new Error('Development IPC path too long.');
  const profile = path.join(home, 'chrome');
  const hosts = path.join(profile, 'NativeMessagingHosts');
  const skills = path.join(home, '.workbuddy/skills/cospace-review');
  const launcher = path.join(home, 'companion');
  await mkdir(hosts, { recursive: true, mode: 0o700 });
  await mkdir(skills, { recursive: true, mode: 0o700 });
  await writeFile(
    launcher,
    '#!/bin/sh\nexport HOME=' +
      quote(home) +
      '\nexport XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share" COSPACE_BROWSER_PROFILE=dev ' +
      DEV_SESSION_ENV +
      '=' +
      quote(sessionPath) +
      '\nexec ' +
      quote(debugBinary) +
      ' "$@"\n',
    { mode: 0o700 },
  );
  await writeHostManifest(hosts, debugHostManifest(home, id));
  await writeFile(
    path.join(home, '.workbuddy/mcp.json'),
    JSON.stringify({ mcpServers: { [serverName]: server(launcher) } }),
    { mode: 0o600 },
  );
  await writeFile(path.join(skills, 'SKILL.md'), cospaceReviewSkill(), { mode: 0o600 });
  console.log(home);
}
const args = process.argv.slice(2);
if (!args.length) await prepare(false);
else if (args.length === 1 && args[0] === '--workbuddy') await prepare(true);
else if (args.length === 1 && args[0] === '--restore') await switchWorkbuddy();
else throw new Error('Expected no arguments, --workbuddy or --restore.');
