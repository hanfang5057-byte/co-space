#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NATIVE_HOST_NAME } from '../native-host-config.ts';
import {
  inspectSkillInstall,
  installSkill,
  uninstallManagedSkill,
} from '../../../packages/skill-install/src/index.ts';
import {
  SKILL_AGENTS,
  skillDirectoryForAgent,
  type SkillAgent,
} from '../../../packages/skill-install/src/index.ts';
import { setupAgent } from '../installer/setup.ts';
import { installNativeHost, uninstallNativeHost } from '../installer/native-host.ts';
import { uninstallCoSpace } from '../installer/uninstall.ts';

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
    return path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'),
      'CoSpace',
      'NativeMessagingHosts',
    );
  throw new Error(`Unsupported platform: ${process.platform}`);
};
const skillFile = path.join(root, 'dist/skills/cospace-review/SKILL.md');

interface SkillTarget {
  agents: SkillAgent[];
  directory: string;
}

async function skillContent(): Promise<string> {
  return readFile(skillFile, 'utf8');
}

function parseSkillTargets(args: string[]): SkillTarget[] {
  let agentName: string | undefined;
  let customPath: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--agent' && !agentName && args[index + 1]) {
      agentName = args[index + 1];
      index += 1;
    } else if (argument === '--path' && !customPath && args[index + 1]) {
      customPath = args[index + 1];
      index += 1;
    } else if (argument === '--global') {
      // Named Agents use their global skill directories by default.
    } else {
      throw new Error(skillUsage());
    }
  }

  if (agentName && customPath) throw new Error(skillUsage());
  if (customPath) {
    if (!path.isAbsolute(customPath)) throw new Error('The --path value must be absolute.');
    return [{ agents: [], directory: path.resolve(customPath) }];
  }
  if (!agentName) throw new Error(skillUsage());
  const agents: SkillAgent[] =
    agentName === 'all'
      ? [...SKILL_AGENTS]
      : isSkillAgent(agentName)
        ? [agentName]
        : (() => {
            throw new Error(skillUsage());
          })();

  const targets = new Map<string, SkillTarget>();
  for (const agent of agents) {
    const directory = skillDirectoryForAgent(agent);
    const current = targets.get(directory);
    if (current) current.agents.push(agent);
    else targets.set(directory, { agents: [agent], directory });
  }
  return [...targets.values()];
}

function isSkillAgent(agent: string): agent is SkillAgent {
  return SKILL_AGENTS.some((supported) => supported === agent);
}

function skillUsage(): string {
  return `Usage: install-skill|update-skill --agent <${SKILL_AGENTS.join('|')}|all> [--global] | --path <absolute skill directory>`;
}

async function installHost(extensionId: string): Promise<void> {
  if (!EXTENSION_ID_PATTERN.test(extensionId || ''))
    throw new Error('Usage: cospace-agent-space install-host <Chrome extension ID>');
  await installNativeHost(root, extensionId, 'legacy');
  console.log(
    `Installed Native Messaging Host for ${extensionId}. Reload CoSpace in chrome://extensions and check the bridge in extension settings.`,
  );
}

function parseSetupOptions(args: string[]): { agent: SkillAgent; extensionId: string } {
  let agent: string | undefined;
  let extensionId: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--agent' && !agent && args[index + 1]) {
      agent = args[index + 1];
      index += 1;
    } else if (argument === '--extension-id' && !extensionId && args[index + 1]) {
      extensionId = args[index + 1];
      index += 1;
    } else throw new Error(setupUsage());
  }
  if (!agent || !isSkillAgent(agent) || !extensionId || !EXTENSION_ID_PATTERN.test(extensionId))
    throw new Error(setupUsage());
  return { agent, extensionId };
}

function setupUsage(): string {
  return `Usage: cospace-agent-space setup --agent <${SKILL_AGENTS.join('|')}> --extension-id <Chrome extension ID>`;
}

async function uninstallHost() {
  const removed = await uninstallNativeHost();
  console.log(
    removed
      ? 'Removed the CoSpace Native Messaging Host registration and runtime. Browser review data was not changed.'
      : 'No CoSpace-owned Native Messaging Host registration was found. Browser review data was not changed.',
  );
}

async function doctor() {
  let installed = false;
  let origin = 'unknown';
  let runtimePath: string | undefined;
  try {
    const manifest: unknown = JSON.parse(
      await readFile(path.join(registration(), `${NATIVE_HOST_NAME}.json`), 'utf8'),
    );
    if (isRecord(manifest)) {
      installed = manifest.name === NATIVE_HOST_NAME && typeof manifest.path === 'string';
      if (typeof manifest.path === 'string') runtimePath = manifest.path;
      if (
        Array.isArray(manifest.allowed_origins) &&
        typeof manifest.allowed_origins[0] === 'string'
      )
        origin = manifest.allowed_origins[0];
    }
  } catch {}
  const runtimeExists = runtimePath
    ? await access(runtimePath).then(
        () => true,
        () => false,
      )
    : false;
  const skillStates = Object.fromEntries(
    await Promise.all(
      SKILL_AGENTS.map(
        async (agent) =>
          [
            agent,
            await inspectSkillInstall(skillDirectoryForAgent(agent), await skillContent()),
          ] as const,
      ),
    ),
  );
  console.log(
    JSON.stringify(
      {
        platform: process.platform,
        node: process.version,
        hostRegistered: installed,
        extensionOrigin: origin,
        hostRuntimePresent: runtimeExists,
        skillAgents: skillStates,
      },
      null,
      2,
    ),
  );
  if (!installed || !runtimeExists) process.exitCode = 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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
} else if (command === 'setup') {
  const options = parseSetupOptions(process.argv.slice(3));
  const result = await setupAgent(root, options.agent, options.extensionId);
  console.log(`CoSpace is set up for ${result.agent}.`);
  console.log(`MCP configuration: ${result.mcpConfig}`);
  console.log(`Skill: ${result.skillDirectory}`);
  console.log('Restart the Agent and reload the CoSpace extension to connect the browser bridge.');
} else if (command === 'install-host') {
  const extensionId = process.argv[3];
  if (!extensionId)
    throw new Error('Usage: cospace-agent-space install-host <Chrome extension ID>');
  await installHost(extensionId);
} else if (command === 'uninstall-host') await uninstallHost();
else if (command === 'uninstall') {
  const result = await uninstallCoSpace(root);
  console.log(
    `Removed ${result.removedMcp.length} CoSpace MCP configuration(s) and ${result.removedSkills} unchanged skill(s).`,
  );
  if (result.hostRemoved) console.log('Removed the CoSpace Chrome bridge registration.');
  if (result.runtimeRemoved)
    console.log('Removed the CoSpace-managed Companion and Node.js runtime.');
  if (result.leftMcpAlone.length) {
    console.error(
      `Left unrecognized or unreadable MCP entries unchanged for: ${result.leftMcpAlone.join(', ')}. Companion files were retained.`,
    );
    process.exitCode = 1;
  }
} else if (command === 'install-skill' || command === 'update-skill') {
  const targets = parseSkillTargets(process.argv.slice(3));
  const content = await skillContent();
  for (const target of targets) {
    const label = target.agents.length ? target.agents.join(', ') : 'custom path';
    try {
      const result = await installSkill(target.directory, content, { replaceModified: true });
      console.log(`CoSpace skill ${result} for ${label} in ${target.directory}.`);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Unknown installation error.';
      console.error(`Could not install the CoSpace skill for ${label}: ${detail}`);
      process.exitCode = 1;
    }
  }
  console.log('Restart the Agent to reload the skill.');
} else if (command === 'uninstall-skill') {
  const targets = parseSkillTargets(process.argv.slice(3));
  for (const target of targets) {
    const removed = await uninstallManagedSkill(target.directory);
    const label = target.agents.length ? target.agents.join(', ') : 'custom path';
    console.log(
      removed
        ? `Removed the unchanged CoSpace skill for ${label} from ${target.directory}.`
        : `No unchanged CoSpace-managed skill was found for ${label}; existing files were left untouched.`,
    );
  }
} else if (command === 'show-skill') {
  process.stdout.write(await skillContent());
} else if (command === 'doctor') await doctor();
else {
  console.log(
    `CoSpace MCP Companion\n\nCommands:\n  cospace-agent-space setup --agent <${SKILL_AGENTS.join('|')}> --extension-id <id>\n  cospace-agent-space mcp\n  cospace-agent-space uninstall\n  cospace-agent-space install-host <extension-id>\n  cospace-agent-space uninstall-host\n  cospace-agent-space install-skill --agent <${SKILL_AGENTS.join('|')}|all> [--global]\n  cospace-agent-space update-skill --agent <agent|all> [--global]\n  cospace-agent-space uninstall-skill --agent <agent|all> [--global]\n  cospace-agent-space install-skill --path <absolute skill directory>\n  cospace-agent-space show-skill\n  cospace-agent-space doctor`,
  );
  if (command !== 'help' && command !== '--help' && command !== '-h') process.exitCode = 2;
}
