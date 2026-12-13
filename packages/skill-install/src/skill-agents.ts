import os from 'node:os';
import path from 'node:path';

/** Agent targets supported by the Companion's global skill installer. */
export const SKILL_AGENTS = [
  'workbuddy',
  'claude-code',
  'codex',
  'cursor',
  'gemini-cli',
  'github-copilot',
  'cline',
  'windsurf',
  'opencode',
] as const;

export type SkillAgent = (typeof SKILL_AGENTS)[number];

const globalSkillDirectories: Record<SkillAgent, string> = {
  workbuddy: '.workbuddy/skills',
  'claude-code': '.claude/skills',
  codex: '.agents/skills',
  cursor: '.cursor/skills',
  'gemini-cli': '.gemini/skills',
  'github-copilot': '.copilot/skills',
  cline: '.agents/skills',
  windsurf: '.codeium/windsurf/skills',
  opencode: '.config/opencode/skills',
};

/** Return the global CoSpace skill directory for a supported Agent. */
export function skillDirectoryForAgent(agent: SkillAgent, homeDirectory = os.homedir()): string {
  return path.join(homeDirectory, globalSkillDirectories[agent], 'cospace-review');
}
