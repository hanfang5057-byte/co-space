import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  SKILL_AGENTS,
  skillDirectoryForAgent,
  type SkillAgent,
} from '../../../packages/skill-install/src/index.ts';
import { uninstallManagedSkill } from '../../../packages/skill-install/src/index.ts';
import { removeAgentMcp } from './agent-config.ts';
import { uninstallNativeHost } from './native-host.ts';

/** Remove CoSpace-owned setup from supported Agents and clean private runtimes when safe. */
export async function uninstallCoSpace(companionRoot: string): Promise<{
  removedMcp: SkillAgent[];
  leftMcpAlone: SkillAgent[];
  removedSkills: number;
  hostRemoved: boolean;
  runtimeRemoved: boolean;
}> {
  const configResults = await Promise.all(
    SKILL_AGENTS.map(async (agent) => {
      try {
        return { agent, status: await removeAgentMcp(agent) };
      } catch {
        return { agent, status: 'error' as const };
      }
    }),
  );
  const removedMcp = configResults
    .filter((result) => result.status === 'removed')
    .map(({ agent }) => agent);
  const leftMcpAlone = configResults
    .filter((result) => result.status === 'unmanaged' || result.status === 'error')
    .map(({ agent }) => agent);
  const skillDirectories = new Set(SKILL_AGENTS.map((agent) => skillDirectoryForAgent(agent)));
  const skillResults = await Promise.all(
    [...skillDirectories].map((directory) => uninstallManagedSkill(directory).catch(() => false)),
  );
  const removedSkills = skillResults.filter(Boolean).length;
  if (leftMcpAlone.length)
    return { removedMcp, leftMcpAlone, removedSkills, hostRemoved: false, runtimeRemoved: false };

  let hostRemoved = false;
  try {
    hostRemoved = await uninstallNativeHost();
  } catch {
    return { removedMcp, leftMcpAlone, removedSkills, hostRemoved: false, runtimeRemoved: false };
  }
  const dataRoot = getCoSpaceDataRoot();
  await Promise.all([
    rm(path.join(dataRoot, 'current-version'), { force: true }),
    rm(path.join(dataRoot, 'current-version.tmp'), { force: true }),
  ]);
  const paths = [path.join(dataRoot, 'versions'), path.join(dataRoot, 'runtimes')];
  await Promise.all(paths.map((directory) => removeAfterCurrentProcess(directory, companionRoot)));
  return { removedMcp, leftMcpAlone, removedSkills, hostRemoved, runtimeRemoved: true };
}

function getCoSpaceDataRoot(): string {
  if (process.platform === 'win32')
    return path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'),
      'CoSpace',
    );
  return path.resolve(
    process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'),
    'cospace',
  );
}

async function removeAfterCurrentProcess(directory: string, companionRoot: string): Promise<void> {
  const currentExecutable = path.resolve(process.execPath);
  const currentRoot = path.resolve(companionRoot);
  const isWithin = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };
  const currentProcessUsesPath =
    isWithin(directory, currentExecutable) || isWithin(directory, currentRoot);
  if (!currentProcessUsesPath) {
    await rm(directory, { recursive: true, force: true });
    return;
  }
  if (process.platform === 'win32') {
    const cleanup = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Start-Sleep -Seconds 3; for ($i = 0; $i -lt 120; $i++) { try { Remove-Item -LiteralPath $env:COSPACE_REMOVE_PATH -Recurse -Force -ErrorAction Stop; break } catch { Start-Sleep -Seconds 1 } }',
      ],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: { ...process.env, COSPACE_REMOVE_PATH: directory },
      },
    );
    cleanup.unref();
  } else {
    const cleanup = spawn('sh', ['-c', 'sleep 2; rm -rf -- "$1"', 'cospace-cleanup', directory], {
      detached: true,
      stdio: 'ignore',
    });
    cleanup.unref();
  }
}
