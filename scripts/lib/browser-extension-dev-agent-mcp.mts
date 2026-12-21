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

interface ConfigSnapshot {
  text: string;
  mode: number;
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

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (Array.isArray(left) && Array.isArray(right))
    return left.length === right.length && left.every((value, i) => deepEqual(value, right[i]));
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key) => key in right && deepEqual(left[key], right[key]))
    );
  }
  return false;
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

function managedFieldsMatch(entry: unknown, agent: DevAgentId, launcher: string): boolean {
  if (!isRecord(entry)) return false;
  const desired = serverEntry(agent, launcher);
  return entry.command === desired.command && deepEqual(entry.args, desired.args);
}

function withoutManagedFields(entry: unknown): unknown {
  if (!isRecord(entry)) return entry;
  const remaining = { ...entry };
  delete remaining.command;
  delete remaining.args;
  return remaining;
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

function parseTomlDocument(existing: string): unknown {
  if (existing.trim().length === 0) return {};
  try {
    return parseToml(existing);
  } catch {
    throw new Error('The existing MCP configuration is not valid TOML.');
  }
}

function validateTomlMutation(
  original: unknown,
  candidateText: string,
  agent: DevAgentId,
  launcher: string,
  updateExisting: boolean,
): void {
  let candidate: unknown;
  try {
    candidate = parseToml(candidateText);
  } catch {
    throw new Error(
      'Cannot safely update cospace-browser-test in this TOML layout (for example an inline mcp_servers table). Use the isolated profile instead.',
    );
  }
  if (!isRecord(original) || !isRecord(candidate))
    throw new Error('The existing TOML configuration must be a table.');
  const desired = serverEntry(agent, launcher);
  const candidateServers = candidate.mcp_servers;
  if (!isRecord(candidateServers))
    throw new Error('Cannot safely update cospace-browser-test in this TOML layout.');
  const candidateEntry = candidateServers[DEV_SERVER_NAME];
  if (!managedFieldsMatch(candidateEntry, agent, launcher))
    throw new Error('The TOML update did not produce the requested development entry.');
  if (updateExisting) {
    const originalServers = isRecord(original.mcp_servers) ? original.mcp_servers : {};
    if (
      !deepEqual(
        withoutManagedFields(candidateEntry),
        withoutManagedFields(originalServers[DEV_SERVER_NAME]),
      )
    )
      throw new Error(
        'Updating cospace-browser-test would change other existing TOML fields; use the isolated profile instead.',
      );
  } else if (!deepEqual(candidateEntry, desired)) {
    throw new Error(
      'Adding cospace-browser-test would change other TOML fields; use the isolated profile instead.',
    );
  }
  const withoutDev = { ...candidateServers };
  delete withoutDev[DEV_SERVER_NAME];
  const originalServers = isRecord(original.mcp_servers) ? { ...original.mcp_servers } : {};
  delete originalServers[DEV_SERVER_NAME];
  const originalRest = { ...original };
  delete originalRest.mcp_servers;
  const candidateRest = { ...candidate };
  delete candidateRest.mcp_servers;
  if (!deepEqual(originalRest, candidateRest) || !deepEqual(originalServers, withoutDev))
    throw new Error(
      'Updating cospace-browser-test would change existing TOML settings; use the isolated profile instead.',
    );
}

function addTomlEntry(before: string | null, agent: DevAgentId, launcher: string): string {
  const existing = before ?? '';
  const original = parseTomlDocument(existing);
  if (!isRecord(original)) throw new Error('The existing MCP config must be a TOML table.');
  const servers = original.mcp_servers;
  if (servers !== undefined && !isRecord(servers))
    throw new Error('The existing mcp_servers value must be a table.');
  if (isRecord(servers) && DEV_SERVER_NAME in servers)
    throw new Error(
      `The config already has ${DEV_SERVER_NAME}; restore or remove it manually first.`,
    );
  const entry = serverEntry(agent, launcher);
  const table =
    `[mcp_servers.${tomlString(DEV_SERVER_NAME)}]\n` +
    `command = ${tomlString(entry.command)}\n` +
    `args = [${entry.args.map(tomlString).join(', ')}]\n`;
  const separator =
    existing.length === 0
      ? ''
      : existing.endsWith('\n\n')
        ? ''
        : existing.endsWith('\n')
          ? '\n'
          : '\n\n';
  const candidate = existing.length === 0 ? table : existing + separator + table;
  validateTomlMutation(original, candidate, agent, launcher, false);
  return candidate;
}

function replaceTomlDevEntry(existing: string, agent: DevAgentId, launcher: string): string {
  const original = parseTomlDocument(existing);
  if (!isRecord(original)) throw new Error('The existing MCP config must be a TOML table.');
  const entry = serverEntry(agent, launcher);
  const lines = existing.split('\n');
  const header =
    /^\[mcp_servers\.(?:cospace-browser-test|"cospace-browser-test"|'cospace-browser-test')\]\s*(?:#.*)?$/;
  const start = lines.findIndex((line) => header.test(line.trim()));
  if (start === -1)
    throw new Error('Existing cospace-browser-test TOML entry uses an unsupported layout.');
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line !== undefined && line.trim().startsWith('[')) {
      end = index;
      break;
    }
  }
  let commandLine = -1;
  let argsLine = -1;
  for (let index = start + 1; index < end; index += 1) {
    const line = lines[index];
    if (line === undefined) continue;
    if (/^\s*command\s*=/.test(line)) commandLine = index;
    if (/^\s*args\s*=/.test(line)) argsLine = index;
  }
  if (commandLine === -1 || argsLine === -1)
    throw new Error('Existing cospace-browser-test TOML entry cannot be updated safely.');
  lines[commandLine] = `command = ${tomlString(entry.command)}`;
  lines[argsLine] = `args = [${entry.args.map(tomlString).join(', ')}]`;
  const candidate = lines.join('\n');
  validateTomlMutation(original, candidate, agent, launcher, true);
  return candidate;
}

async function readOptionalFile(file: string): Promise<ConfigSnapshot | null> {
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
 * the atomic replace. An existing development entry is never overwritten, and
 * failures before the replace remove the temporary backup so a retry is not
 * blocked.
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
  try {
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
    const latest = await readOptionalFile(configPath);
    if ((latest?.text ?? null) !== before) throw new Error('Concurrent edit. Config preserved.');
    await rename(temp, configPath);
  } catch (error: unknown) {
    await removeBackup(backup).catch(() => {});
    throw error;
  }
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
  const recheck = await readOptionalFile(configPath);
  if ((recheck?.text ?? null) !== (current?.text ?? null))
    throw new Error('Config changed during restore. The backup was preserved.');
  if (original === null) {
    if (recheck !== null) await rm(configPath);
  } else {
    const temp = path.join(backup, 'next');
    await writeFile(temp, original.text, { flag: 'wx', mode: current?.mode ?? original.mode });
    const confirm = await readOptionalFile(configPath);
    if ((confirm?.text ?? null) !== (current?.text ?? null)) {
      await rm(temp, { force: true });
      throw new Error('Config changed during restore. The backup was preserved.');
    }
    await rename(temp, configPath);
  }
  await removeBackup(backup);
  return configPath;
}

async function replaceIfUnchanged(
  configPath: string,
  before: ConfigSnapshot | null,
  after: string,
  mode: number,
): Promise<void> {
  const temp = path.join(
    path.dirname(configPath),
    `.${path.basename(configPath)}.cospace-dev.${process.pid}.tmp`,
  );
  await writeFile(temp, after, { flag: 'wx', mode });
  try {
    const latest = await readOptionalFile(configPath);
    if ((latest?.text ?? null) !== (before?.text ?? null))
      throw new Error('Concurrent edit in the isolated Agent config. Settings preserved.');
    await rename(temp, configPath);
  } catch (error: unknown) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** Prepare isolated development HOME configs without overwriting client settings. */
export async function prepareIsolatedAgentConfigs(home: string, launcher: string): Promise<void> {
  for (const agent of DEV_AGENT_IDS) {
    const configPath = agentConfigPath(home, agent);
    const existing = await readOptionalFile(configPath);
    const target = AGENT_TARGETS[agent];
    const desired = serverEntry(agent, launcher);
    if (target.kind === 'json') {
      if (existing === null) {
        await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
        const content =
          JSON.stringify({ mcpServers: { [DEV_SERVER_NAME]: desired } }, null, 2) + '\n';
        await replaceIfUnchanged(configPath, null, content, 0o600);
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(existing.text);
      } catch {
        throw new Error('The existing isolated MCP configuration is not valid JSON.');
      }
      if (!isRecord(parsed)) throw new Error('The existing isolated MCP config must be an object.');
      const servers = parsed.mcpServers;
      if (servers !== undefined && !isRecord(servers))
        throw new Error('The existing isolated mcpServers value must be an object.');
      const currentServers = servers ?? {};
      const currentEntry = currentServers[DEV_SERVER_NAME];
      if (currentEntry !== undefined) {
        if (!isRecord(currentEntry))
          throw new Error('The existing isolated cospace-browser-test entry must be an object.');
        if (managedFieldsMatch(currentEntry, agent, launcher)) continue;
      }
      const nextEntry =
        currentEntry === undefined
          ? desired
          : { ...currentEntry, command: desired.command, args: desired.args };
      const content =
        JSON.stringify(
          {
            ...parsed,
            mcpServers: { ...currentServers, [DEV_SERVER_NAME]: nextEntry },
          },
          null,
          2,
        ) + '\n';
      await replaceIfUnchanged(configPath, existing, content, existing.mode);
      continue;
    }
    if (existing === null) {
      await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
      const content = addTomlEntry(null, agent, launcher);
      await replaceIfUnchanged(configPath, null, content, 0o600);
      continue;
    }
    const parsed = parseTomlDocument(existing.text);
    if (!isRecord(parsed))
      throw new Error('The existing isolated MCP config must be a TOML table.');
    const servers = parsed.mcp_servers;
    if (servers !== undefined && !isRecord(servers))
      throw new Error('The existing isolated mcp_servers value must be a table.');
    if (isRecord(servers) && DEV_SERVER_NAME in servers) {
      const currentEntry = servers[DEV_SERVER_NAME];
      if (!isRecord(currentEntry))
        throw new Error('The existing isolated cospace-browser-test entry must be a table.');
      if (managedFieldsMatch(currentEntry, agent, launcher)) continue;
      const content = replaceTomlDevEntry(existing.text, agent, launcher);
      await replaceIfUnchanged(configPath, existing, content, existing.mode);
      continue;
    }
    const content = addTomlEntry(existing.text, agent, launcher);
    await replaceIfUnchanged(configPath, existing, content, existing.mode);
  }
}
