import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { configureAgentMcp } from './agent-config.ts';
import { installNativeHost } from './native-host.ts';
import {
  SKILL_AGENTS,
  skillDirectoryForAgent,
  type SkillAgent,
} from '../../../packages/skill-install/src/index.ts';
import { inspectSkillInstall, installSkill } from '../../../packages/skill-install/src/index.ts';
import { validateAgentMcp } from './agent-config.ts';
import { AGENT_CO_SPACE_VERSION } from '../version.ts';

/** Install the MCP entry, managed skill, and Chrome bridge for one Agent. */
export async function setupAgent(
  companionRoot: string,
  agent: SkillAgent,
  extensionId: string,
): Promise<{ agent: SkillAgent; mcpConfig: string; skillDirectory: string; hostManifest: string }> {
  if (!SKILL_AGENTS.includes(agent)) throw new Error(`Unsupported Agent: ${agent}`);
  const skillFile = path.join(companionRoot, 'dist/skills/cospace-review/SKILL.md');
  await access(path.join(companionRoot, 'dist/mcp-entry.mjs'));
  const skill = await readFile(skillFile, 'utf8');
  const skillDirectory = skillDirectoryForAgent(agent);
  if ((await inspectSkillInstall(skillDirectory, skill)) === 'unsafe')
    throw new Error('The existing CoSpace skill directory is unsafe; it was left unchanged.');
  const companionCli = path.join(companionRoot, 'dist/cospace-agent-space.mjs');
  const runtimeExecutable = process.execPath;
  await validateAgentMcp(agent, runtimeExecutable, companionCli);
  const hostManifest = await installNativeHost(
    companionRoot,
    extensionId,
    AGENT_CO_SPACE_VERSION,
    runtimeExecutable,
  );
  await installSkill(skillDirectory, skill, { replaceModified: true });
  const mcpConfig = await configureAgentMcp(agent, runtimeExecutable, companionCli);
  return { agent, mcpConfig, skillDirectory, hostManifest };
}
