import { randomBytes } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from 'jsonc-parser';
import { parse as parseToml } from 'smol-toml';
import { type SkillAgent } from '../../../packages/skill-install/src/index.ts';

interface AgentConfigTarget {
  file: string;
  key: string;
  format: 'jsonc' | 'toml';
}

const home = os.homedir();
const jsonTargets: Record<Exclude<SkillAgent, 'codex'>, AgentConfigTarget> = {
  workbuddy: { file: path.join(home, '.workbuddy/mcp.json'), key: 'mcpServers', format: 'jsonc' },
  'claude-code': { file: path.join(home, '.claude.json'), key: 'mcpServers', format: 'jsonc' },
  cursor: { file: path.join(home, '.cursor/mcp.json'), key: 'mcpServers', format: 'jsonc' },
  'gemini-cli': {
    file: path.join(home, '.gemini/settings.json'),
    key: 'mcpServers',
    format: 'jsonc',
  },
  'github-copilot': {
    file: copilotConfigPath(),
    key: 'mcpServers',
    format: 'jsonc',
  },
  cline: { file: clineConfigPath(), key: 'mcpServers', format: 'jsonc' },
  windsurf: {
    file: path.join(home, '.codeium/windsurf/mcp_config.json'),
    key: 'mcpServers',
    format: 'jsonc',
  },
  opencode: {
    file: path.join(
      process.env.XDG_CONFIG_HOME || path.join(home, '.config'),
      'opencode/opencode.json',
    ),
    key: 'mcp',
    format: 'jsonc',
  },
};

/** Add or update the CoSpace MCP server in one Agent's user configuration. */
export async function configureAgentMcp(
  agent: SkillAgent,
  nodeExecutable: string,
  companionCli: string,
): Promise<string> {
  const plan = await prepareAgentMcp(agent, nodeExecutable, companionCli);
  await mkdir(path.dirname(plan.target.file), { recursive: true, mode: 0o700 });
  if (plan.source !== null) await backupConfig(plan.target.file, plan.source, plan.mode);
  await atomicWrite(plan.target.file, plan.content, plan.mode);
  return plan.target.file;
}

/** Check that the Agent MCP config can be updated without changing it. */
export async function validateAgentMcp(
  agent: SkillAgent,
  nodeExecutable: string,
  companionCli: string,
): Promise<void> {
  await prepareAgentMcp(agent, nodeExecutable, companionCli);
}

/** Remove an Agent's MCP entry only when it matches a known CoSpace command. */
export async function removeAgentMcp(
  agent: SkillAgent,
): Promise<'removed' | 'missing' | 'unmanaged'> {
  const target =
    agent === 'codex'
      ? { file: path.join(home, '.codex/config.toml'), key: 'mcp_servers', format: 'toml' as const }
      : jsonTargets[agent];
  const source = await readOptional(target.file);
  if (source === null) return 'missing';
  const result =
    target.format === 'toml'
      ? removeCodexTomlEntry(source)
      : removeJsonEntry(source, target, agent);
  if (result.status !== 'removed') return result.status;
  await backupConfig(target.file, source, await fileMode(target.file));
  await atomicWrite(target.file, result.content, await fileMode(target.file));
  return 'removed';
}

async function prepareAgentMcp(agent: SkillAgent, nodeExecutable: string, companionCli: string) {
  const target =
    agent === 'codex'
      ? { file: path.join(home, '.codex/config.toml'), key: 'mcp_servers', format: 'toml' as const }
      : jsonTargets[agent];
  const source = await readOptional(target.file);
  const content =
    target.format === 'toml'
      ? updateCodexToml(source ?? '', nodeExecutable, companionCli)
      : updateJsonConfig(source ?? '{}\n', target, agent, nodeExecutable, companionCli);
  const mode = source ? await fileMode(target.file) : 0o600;
  return { target, source, content, mode };
}

function updateJsonConfig(
  source: string,
  target: AgentConfigTarget,
  agent: SkillAgent,
  nodeExecutable: string,
  companionCli: string,
): string {
  const errors: ParseError[] = [];
  const config: unknown = parse(source, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length || !isRecord(config)) {
    const details = errors.map(({ error }) => printParseErrorCode(error)).join(', ');
    throw new Error(`Cannot safely read ${agent} MCP config${details ? ` (${details})` : ''}.`);
  }
  const entry =
    agent === 'opencode'
      ? { type: 'local', command: [nodeExecutable, companionCli, 'mcp'], enabled: true }
      : { command: nodeExecutable, args: [companionCli, 'mcp'] };
  const current = config[target.key];
  if (
    current !== undefined &&
    (current === null || typeof current !== 'object' || Array.isArray(current))
  )
    throw new Error(`The ${target.key} value in ${agent}'s MCP config is not an object.`);
  const currentEntry = isRecord(current) ? current.cospace : undefined;
  if (currentEntry !== undefined && !isCoSpaceEntry(currentEntry))
    throw new Error(
      `The existing cospace MCP entry in ${agent}'s config is not CoSpace-managed; it was left unchanged.`,
    );
  const pathSegments = [target.key, 'cospace'];
  const edits = modify(source, pathSegments, entry, {
    formattingOptions: {
      insertSpaces: true,
      tabSize: 2,
      eol: source.includes('\r\n') ? '\r\n' : '\n',
    },
  });
  const updated = applyEdits(source, edits);
  const normalized = updated.endsWith('\n') ? updated : `${updated}\n`;
  const validationErrors: ParseError[] = [];
  parse(normalized, validationErrors, { allowTrailingComma: true, disallowComments: false });
  if (validationErrors.length) throw new Error(`Could not safely update ${agent}'s MCP config.`);
  return normalized;
}

function updateCodexToml(source: string, nodeExecutable: string, companionCli: string): string {
  let parsed: unknown;
  try {
    parsed = parseToml(source);
  } catch {
    throw new Error('Cannot safely read Codex config.toml; it was left unchanged.');
  }
  if (!isRecord(parsed))
    throw new Error('Codex config.toml root is not a table; it was left unchanged.');
  const servers = parsed.mcp_servers;
  if (servers !== undefined && !isRecord(servers))
    throw new Error('Codex mcp_servers is not a table; config was left unchanged.');
  const existing = isRecord(servers) ? servers.cospace : undefined;
  if (existing !== undefined && !isCoSpaceEntry(existing))
    throw new Error(
      'The existing cospace MCP entry in Codex config is not CoSpace-managed; it was left unchanged.',
    );

  const block = `[mcp_servers.cospace]\ncommand = ${JSON.stringify(nodeExecutable)}\nargs = [${JSON.stringify(companionCli)}, "mcp"]`;
  const withoutOld = source
    .replace(/(?:^|\n)\[mcp_servers\.cospace\][\s\S]*?(?=\n\s*\[|$)/g, '\n')
    .trimEnd();
  const updated = `${withoutOld ? `${withoutOld}\n\n` : ''}${block}\n`;
  try {
    parseToml(updated);
  } catch {
    throw new Error('Codex config.toml could not be safely updated; it was left unchanged.');
  }
  return updated;
}

function removeJsonEntry(
  source: string,
  target: AgentConfigTarget,
  agent: SkillAgent,
): { status: 'removed'; content: string } | { status: 'missing' | 'unmanaged' } {
  const errors: ParseError[] = [];
  const config: unknown = parse(source, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length || !isRecord(config))
    throw new Error(`Cannot safely read ${agent} MCP config; it was left unchanged.`);
  const servers = config[target.key];
  if (!isRecord(servers) || servers.cospace === undefined) return { status: 'missing' };
  if (!isCoSpaceEntry(servers.cospace)) return { status: 'unmanaged' };
  const updated = applyEdits(
    source,
    modify(source, [target.key, 'cospace'], undefined, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
        eol: source.includes('\r\n') ? '\r\n' : '\n',
      },
    }),
  );
  const validationErrors: ParseError[] = [];
  parse(updated, validationErrors, { allowTrailingComma: true, disallowComments: false });
  if (validationErrors.length) throw new Error(`Could not safely update ${agent}'s MCP config.`);
  return { status: 'removed', content: updated };
}

function removeCodexTomlEntry(
  source: string,
): { status: 'removed'; content: string } | { status: 'missing' | 'unmanaged' } {
  let parsed: unknown;
  try {
    parsed = parseToml(source);
  } catch {
    throw new Error('Cannot safely read Codex config.toml; it was left unchanged.');
  }
  if (
    !isRecord(parsed) ||
    !isRecord(parsed.mcp_servers) ||
    parsed.mcp_servers.cospace === undefined
  )
    return { status: 'missing' };
  if (!isCoSpaceEntry(parsed.mcp_servers.cospace)) return { status: 'unmanaged' };
  const tablePattern = /(?:^|\n)\[mcp_servers\.cospace\][\s\S]*?(?=\n\s*\[|$)/g;
  if (!tablePattern.test(source))
    throw new Error(
      'The CoSpace Codex entry is not a standalone TOML table; it was left unchanged.',
    );
  tablePattern.lastIndex = 0;
  const updated = source.replace(tablePattern, '\n');
  try {
    parseToml(updated);
  } catch {
    throw new Error('Codex config.toml could not be safely updated; it was left unchanged.');
  }
  return { status: 'removed', content: updated };
}

function isCoSpaceEntry(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const args = value.args;
  if (Array.isArray(value.command)) {
    return (
      value.command.some((part) => typeof part === 'string' && part.includes('agent-co-space')) &&
      value.command.includes('mcp')
    );
  }
  if (typeof value.command !== 'string' || !Array.isArray(args)) return false;
  const stringArgs = args.filter((argument): argument is string => typeof argument === 'string');
  const command = value.command.toLowerCase();
  if (
    (command === 'npx' || command.endsWith('/npx') || command.endsWith('\\npx.cmd')) &&
    stringArgs.some((argument) => argument === 'agent-co-space') &&
    stringArgs.some((argument) => argument === 'mcp')
  )
    return true;
  return (
    stringArgs.some((argument) =>
      argument.replaceAll('\\', '/').includes('/agent-co-space/bin/cospace-agent-space'),
    ) && stringArgs.includes('mcp')
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clineConfigPath(): string {
  const configuredPath = process.env.CLINE_MCP_SETTINGS_PATH;
  if (configuredPath) return path.resolve(configuredPath);
  return path.join(home, '.cline/data/settings/cline_mcp_settings.json');
}

function copilotConfigPath(): string {
  const copilotHome = process.env.COPILOT_HOME || path.join(home, '.copilot');
  return path.join(copilotHome, 'mcp-config.json');
}

async function readOptional(file: string): Promise<string | null> {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink() || !info.isFile())
      throw new Error('MCP config path is not a regular file.');
    return await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function fileMode(file: string): Promise<number> {
  return (await lstat(file)).mode & 0o777;
}

async function atomicWrite(file: string, content: string, mode: number): Promise<void> {
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${randomBytes(8).toString('hex')}.tmp`,
  );
  try {
    await writeFile(temporary, content, { mode, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
  }
}

async function backupConfig(file: string, content: string, mode: number): Promise<void> {
  const backup = `${file}.cospace-backup`;
  try {
    const info = await lstat(backup);
    if (info.isSymbolicLink() || !info.isFile())
      throw new Error('The CoSpace config backup path is not a regular file.');
    return;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  await writeFile(backup, content, { mode, flag: 'wx' });
}

function isMissing(error: unknown): error is NodeJS.ErrnoException {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT';
}
