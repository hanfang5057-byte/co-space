import { constants, access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { cospaceReviewSkill } from '../packages/agent-contract/src/index.ts';
import {
  DEV_SESSION_ENV,
  ensureExtensionDevHome,
  extensionDevSessionPath,
  readActiveExtensionDevHome,
} from './lib/browser-extension-dev-session.mts';
import {
  debugHostManifest,
  extensionIdFromManifest,
  writeHostManifest,
} from './lib/browser-extension-dev-host.mts';
import {
  configureDailyAgent,
  isDevAgentId,
  prepareIsolatedAgentConfigs,
  restoreDailyAgent,
  type DevAgentId,
} from './lib/browser-extension-dev-agent-mcp.mts';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const debugBinary = path.join(
  root,
  'apps/cospace-companion/target/release',
  process.platform === 'win32' ? 'cospace-companion.exe' : 'cospace-companion',
);
const extensionManifest = path.join(root, 'apps/browser-extension/manifest.json');
const sessionPath = extensionDevSessionPath(root);
const configureScript = fileURLToPath(import.meta.url);
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

async function configureAgent(agent: DevAgentId) {
  const home = await readActiveExtensionDevHome(root);
  if (!home)
    throw new Error(
      'The development watcher is not ready; start `npm run dev:browser-extension` and retry.',
    );
  const configPath = await configureDailyAgent({
    home: os.homedir(),
    agent,
    launcher: path.join(home, 'companion'),
  });
  console.log(configPath);
  console.log(home);
}

async function prepareDevelopmentHome(id: string) {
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
    '#!/bin/sh\nexport COSPACE_AGENT_HOME=' +
      quote(os.homedir()) +
      '\nexport COSPACE_DEV_CONFIGURE_SCRIPT=' +
      quote(configureScript) +
      '\nexport HOME=' +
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
  await prepareIsolatedAgentConfigs(home, launcher);
  await writeFile(path.join(skills, 'SKILL.md'), cospaceReviewSkill(), { mode: 0o600 });
  console.log(home);
}
const args = process.argv.slice(2);
let agent: DevAgentId | undefined;
let restore = false;
let workbuddyAlias = false;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '--restore') {
    restore = true;
    continue;
  }
  if (arg === '--workbuddy') {
    workbuddyAlias = true;
    continue;
  }
  if (arg === '--agent') {
    const value = args[index + 1];
    if (value === undefined || !isDevAgentId(value))
      throw new Error('Expected --agent with claude-code, codex, cursor or workbuddy.');
    agent = value;
    index += 1;
    continue;
  }
  throw new Error('Expected no arguments, --agent <id>, --workbuddy or --restore.');
}
if (workbuddyAlias) {
  if (agent !== undefined || restore) throw new Error('--workbuddy cannot be combined.');
  agent = 'workbuddy';
}
if (agent === undefined && restore) agent = 'workbuddy';
if (agent !== undefined) {
  if (restore) {
    await restoreDailyAgent({ home: os.homedir(), agent });
  } else {
    if (!['darwin', 'linux'].includes(process.platform))
      throw new Error('Isolated development requires macOS or Linux.');
    await access(debugBinary, constants.X_OK);
    await configureAgent(agent);
  }
} else {
  if (args.length !== 0)
    throw new Error('Expected no arguments, --agent <id>, --workbuddy or --restore.');
  if (!['darwin', 'linux'].includes(process.platform))
    throw new Error('Isolated development requires macOS or Linux.');
  await access(debugBinary, constants.X_OK);
  const id = extensionIdFromManifest(JSON.parse(await readFile(extensionManifest, 'utf8')));
  await prepareDevelopmentHome(id);
}
