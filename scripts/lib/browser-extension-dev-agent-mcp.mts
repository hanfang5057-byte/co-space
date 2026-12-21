import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';

/** Server name reserved for one checkout's development MCP entry. */
export const DEV_SERVER_NAME = 'cospace-browser-test';

/** Known Agents whose MCP configuration can receive a development entry. */
export type DevAgentId = 'claude-code' | 'codex' | 'cursor' | 'workbuddy';

interface AgentTarget {
  config: string;
  kind: 'json' | 'toml';
}

const AGENT_TARGETS: Record<DevAgentId, AgentTarget> = {
  'claude-code': { config: '.claude.json', kind: 'json' },
  codex: { config: '.codex/config.toml', kind: 'toml' },
  cursor: { config: '.cursor/mcp.json', kind: 'json' },
  workbuddy: { config: '.workbuddy/mcp.json', kind: 'json' },
};

export const DEV_AGENT_IDS = Object.keys(AGENT_TARGETS) as DevAgentId[];

export function isDevAgentId(value: string): value is DevAgentId {
  return Object.prototype.hasOwnProperty.call(AGENT_TARGETS, value);
}

export function agentConfigPath(home: string, agent: DevAgentId): string {
  return path.join(home, AGENT_TARGETS[agent].config);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function backupDirectory(configPath: string): string {
  return `${configPath}.cospace-debug`;
}

function serverEntry(agent: DevAgentId, launcher: string) {
  return { command: launcher, args: ['mcp', '--agent', agent] };
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function addJsonEntry(before: string | null, agent: DevAgentId, launcher: string): string {
  let parsed: unknown = {};
  if (before !== null && before.trim().length > 0) {
    try {
      parsed = JSON.parse(before);
    } catch {
      throw new Error('The existing MCP configuration is not valid JSON.');
    }
  }
  if (!isRecord(parsed)) throw new Error('The existing MCP config must be a JSON object.');
  const current = parsed.mcpServers;
  if (current !== undefined && !isRecord(current))
    throw new Error('The existing mcpServers value must be an object.');
  const servers = current ?? {};
  if (DEV_SERVER_NAME in servers)
    throw new Error(
      `The config already has ${DEV_SERVER_NAME}; restore or remove it manually first.`,
    );
  return (
    JSON.stringify(
      {
        ...parsed,
        mcpServers: { ...servers, [DEV_SERVER_NAME]: serverEntry(agent, launcher) },
      },
      null,
      2,
    ) + '\n'
  );
}

function addTomlEntry(before: string | null, agent: DevAgentId, launcher: string): string {
  const existing = before ?? '';
  if (existing.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = parseToml(existing);
    } catch {
      throw new Error('The existing MCP configuration is not valid TOML.');
    }
    if (!isRecord(parsed)) throw new Error('The existing MCP config must be a TOML table.');
    const servers = parsed.mcp_servers;
    if (servers !== undefined && !isRecord(servers))
      throw new Error('The existing mcp_servers value must be a table.');
    if (isRecord(servers) && DEV_SERVER_NAME in servers)
      throw new Error(
        `The config already has ${DEV_SERVER_NAME}; restore or remove it manually first.`,
      );
  }
  const entry = serverEntry(agent, launcher);
  const table =
    `[mcp_servers.${tomlString(DEV_SERVER_NAME)}]\n` +
    `command = ${tomlString(entry.command)}\n` +
    `args = [${entry.args.map(tomlString).join(', ')}]\n`;
  if (existing.length === 0) return table;
  const separator = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  return existing + separator + table;
}

async function readOptionalFile(file: string): Promise<{ text: string; mode: number } | null> {
  let info: Stats;
  try {
    info = await lstat(file);
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink())
    throw new Error('Expected an MCP configuration file, not a symlink or directory.');
  return { text: await readFile(file, 'utf8'), mode: info.mode & 0o777 };
}

async function removeBackup(backup: string): Promise<void> {
  for (const name of ['next', 'hash', 'original', 'absent']) {
    await rm(path.join(backup, name), { force: true });
  }
  await rmdir(backup);
}

/**
 * Add only the development server entry to one Agent's configuration.
 *
 * The original bytes (or an absence marker) are saved beside the file before
 * the atomic replace. An existing development entry is never overwritten.
 */
export async function configureDailyAgent(options: {
  home: string;
  agent: DevAgentId;
  launcher: string;
}): Promise<string> {
  const configPath = agentConfigPath(options.home, options.agent);
  const current = await readOptionalFile(configPath);
  const before = current?.text ?? null;
  const target = AGENT_TARGETS[options.agent];
  const after =
    target.kind === 'json'
      ? addJsonEntry(before, options.agent, options.launcher)
      : addTomlEntry(before, options.agent, options.launcher);
  await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const backup = backupDirectory(configPath);
  await mkdir(backup, { mode: 0o700 });
  await writeFile(path.join(backup, 'hash'), digest(before ?? '') + digest(after), {
    flag: 'wx',
    mode: 0o600,
  });
  if (before === null) {
    await writeFile(path.join(backup, 'absent'), '', { flag: 'wx', mode: 0o600 });
  } else {
    await writeFile(path.join(backup, 'original'), before, { flag: 'wx', mode: 0o600 });
  }
  const temp = path.join(backup, 'next');
  await writeFile(temp, after, { flag: 'wx', mode: current?.mode ?? 0o600 });
  if ((await readOptionalFile(configPath))?.text !== before)
    throw new Error('Concurrent edit. Config preserved.');
  await rename(temp, configPath);
  return configPath;
}

/**
 * Restore the exact configuration bytes saved before {@link configureDailyAgent}.
 *
 * A concurrent edit is preserved: the hash mismatch refuses the restore while
 * keeping the backup beside the config for a manual single-entry removal.
 */
export async function restoreDailyAgent(options: {
  home: string;
  agent: DevAgentId;
}): Promise<string> {
  const configPath = agentConfigPath(options.home, options.agent);
  const backup = backupDirectory(configPath);
  let backupInfo: Stats;
  try {
    backupInfo = await lstat(backup);
  } catch (error: unknown) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      throw new Error('No CoSpace development backup exists for this Agent.');
    throw error;
  }
  if (!backupInfo.isDirectory() || backupInfo.isSymbolicLink())
    throw new Error('Invalid CoSpace development backup directory.');
  const absent = await readOptionalFile(path.join(backup, 'absent'));
  const original = await readOptionalFile(path.join(backup, 'original'));
  if ((absent !== null && original !== null) || (absent === null && original === null))
    throw new Error('Invalid CoSpace development backup contents.');
  const current = await readOptionalFile(configPath);
  const hashFile = path.join(backup, 'hash');
  let storedHash: string;
  try {
    storedHash = await readFile(hashFile, 'utf8');
  } catch {
    throw new Error('Invalid CoSpace development backup hash.');
  }
  if (storedHash !== digest(original?.text ?? '') + digest(current?.text ?? ''))
    throw new Error(
      'Config or backup changed. The backup was preserved; remove only the development entry manually.',
    );
  if (original === null) {
    if (current !== null) await rm(configPath);
  } else {
    const temp = path.join(backup, 'next');
    await writeFile(temp, original.text, { flag: 'wx', mode: current?.mode ?? original.mode });
    await rename(temp, configPath);
  }
  await removeBackup(backup);
  return configPath;
}

/** Prepare isolated development HOME configs for every known Agent. */
export async function prepareIsolatedAgentConfigs(home: string, launcher: string): Promise<void> {
  for (const agent of DEV_AGENT_IDS) {
    const configPath = agentConfigPath(home, agent);
    await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
    const target = AGENT_TARGETS[agent];
    const content =
      target.kind === 'json'
        ? JSON.stringify(
            { mcpServers: { [DEV_SERVER_NAME]: serverEntry(agent, launcher) } },
            null,
            2,
          ) + '\n'
        : `[mcp_servers.${tomlString(DEV_SERVER_NAME)}]\n` +
          `command = ${tomlString(launcher)}\n` +
          `args = [${serverEntry(agent, launcher).args.map(tomlString).join(', ')}]\n`;
    await writeFile(configPath, content, { mode: 0o600 });
  }
}
