import { spawnSync } from 'node:child_process';
import { copyFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cospaceReviewSkill } from '../packages/agent-contract/src/index.ts';
import { skillDirectoryForAgent } from '../packages/skill-install/src/index.ts';
import {
  parseDevSkillOptions,
  refreshInstalledSkills,
  syncInstalledSkills,
} from '../scripts/dev-skill.mts';
import type { SkillSyncResult } from '../scripts/dev-skill.mts';
import {
  extensionDevActiveHomePath,
  extensionDevHomePath,
  extensionDevSessionPath,
  startExtensionDevSession,
  stopExtensionDevSession,
  writeActiveExtensionDevHome,
} from '../scripts/lib/browser-extension-dev-session.mts';
import { browserHostLocations } from '../scripts/lib/browser-extension-dev-host.mts';
import { DEBUG_NATIVE_HOST_NAME } from '../apps/browser-extension/native-host-config.ts';
import {
  DEV_AGENT_IDS,
  DEV_SERVER_NAME,
  agentConfigPath,
  configureDailyAgent,
  prepareIsolatedAgentConfigs,
  restoreDailyAgent,
} from '../scripts/lib/browser-extension-dev-agent-mcp.mts';
import { parse as parseToml } from 'smol-toml';

const desired = cospaceReviewSkill();
const digest = (text: string): string => createHash('sha256').update(text).digest('hex');
/**
 * Real path of the OS temp root: macOS `os.tmpdir()` is `/var/...`, and `/var` is a
 * symlink to `/private/var`. The skill installer deliberately rejects any symlink in
 * the path, so fixtures must start from the resolved root while the symlink cases
 * below keep asserting that protection.
 */
const tempRoot = await realpath(os.tmpdir());

interface InstalledCopy {
  home: string;
  directory: string;
  skillFile: string;
  markerFile: string;
}

/**
 * Create one Agent skill directory with an installed copy and optional marker.
 *
 * `marker` defaults to the digest of the installed text, which is the shape a managed,
 * unedited copy has; `null` leaves the copy unmanaged.
 */
async function withInstalledCopy(
  installed: string,
  options: { marker?: string | null } = {},
  run: (copy: InstalledCopy) => Promise<void>,
): Promise<void> {
  const home = await mkdtemp(path.join(tempRoot, 'cospace-dev-skill-'));
  try {
    const directory = skillDirectoryForAgent('workbuddy', home);
    await mkdir(directory, { recursive: true });
    const skillFile = path.join(directory, 'SKILL.md');
    await writeFile(skillFile, installed);
    const markerFile = path.join(directory, '.cospace-install.json');
    const marker = options.marker === undefined ? digest(installed) : options.marker;
    if (marker !== null) {
      await writeFile(markerFile, `${JSON.stringify({ schema: 1, sha256: marker }, null, 2)}\n`);
    }
    await run({ home, directory, skillFile, markerFile });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

/** Sync the generated skill for one temporary home directory. */
async function sync(home: string, apply: boolean): Promise<readonly SkillSyncResult[]> {
  return syncInstalledSkills(desired, { agents: ['workbuddy'], homeDirectory: home, apply });
}

/** Hidden copies of replaced skill text, in directory order. */
async function backups(directory: string): Promise<string[]> {
  return (await readdir(directory)).filter((name) => name.startsWith('.SKILL.md.cospace-bak.'));
}

test('updates an outdated copy CoSpace installed and nobody edited', async () => {
  await withInstalledCopy('an older CoSpace skill\n', {}, async (copy) => {
    const results = await sync(copy.home, true);
    assert.deepEqual(
      results.map((result) => result.outcome),
      ['updated'],
    );
    assert.equal(await readFile(copy.skillFile, 'utf8'), desired);
    const marker = JSON.parse(await readFile(copy.markerFile, 'utf8')) as { sha256: string };
    assert.equal(marker.sha256, digest(desired));
  });
});

test('reports drift without writing when apply is false', async () => {
  await withInstalledCopy('an older CoSpace skill\n', {}, async (copy) => {
    const results = await sync(copy.home, false);
    assert.deepEqual(
      results.map((result) => result.outcome),
      ['would-update'],
    );
    assert.equal(await readFile(copy.skillFile, 'utf8'), 'an older CoSpace skill\n');
  });
});

test('leaves a copy edited after install alone and reports it', async () => {
  await withInstalledCopy(
    'my own wording\n',
    { marker: digest('the original text\n') },
    async (copy) => {
      const results = await sync(copy.home, true);
      assert.deepEqual(
        results.map((result) => [result.state, result.outcome]),
        [['modified', 'left-alone']],
      );
      assert.equal(await readFile(copy.skillFile, 'utf8'), 'my own wording\n');
      assert.equal((await backups(copy.directory)).length, 0);
      const marker = JSON.parse(await readFile(copy.markerFile, 'utf8')) as { sha256: string };
      assert.equal(marker.sha256, digest('the original text\n'));
      const again = await sync(copy.home, true);
      assert.deepEqual(
        again.map((result) => [result.state, result.outcome]),
        [['modified', 'left-alone']],
      );
      assert.equal(await readFile(copy.skillFile, 'utf8'), 'my own wording\n');
    },
  );
});

test('leaves an edited copy without a marker alone, even when apply is false', async () => {
  await withInstalledCopy('my own wording\n', { marker: null }, async (copy) => {
    const results = await sync(copy.home, false);
    assert.deepEqual(
      results.map((result) => [result.state, result.outcome]),
      [['modified', 'left-alone']],
    );
    assert.equal(await readFile(copy.skillFile, 'utf8'), 'my own wording\n');
    const applied = await sync(copy.home, true);
    assert.deepEqual(
      applied.map((result) => [result.state, result.outcome]),
      [['modified', 'left-alone']],
    );
    assert.equal(await readFile(copy.skillFile, 'utf8'), 'my own wording\n');
    await assert.rejects(stat(copy.markerFile));
  });
});

test('leaves a copy with a corrupt marker alone', async () => {
  await withInstalledCopy('my own wording\n', { marker: null }, async (copy) => {
    await writeFile(copy.markerFile, '{"schema":1,"sha256":\n');
    const results = await sync(copy.home, true);
    assert.deepEqual(
      results.map((result) => [result.state, result.outcome]),
      [['modified', 'left-alone']],
    );
    assert.equal(await readFile(copy.skillFile, 'utf8'), 'my own wording\n');
    assert.equal(await readFile(copy.markerFile, 'utf8'), '{"schema":1,"sha256":\n');
    assert.equal((await backups(copy.directory)).length, 0);
  });
});

test('adopts a marker-less copy that already matches', async () => {
  await withInstalledCopy(desired, { marker: null }, async (copy) => {
    const results = await sync(copy.home, true);
    assert.deepEqual(
      results.map((result) => [result.state, result.outcome]),
      [['unmanaged', 'current']],
    );
    const marker = JSON.parse(await readFile(copy.markerFile, 'utf8')) as { sha256: string };
    assert.equal(marker.sha256, digest(desired));
  });
});

test('leaves a symlinked Agent directory alone without touching its target', async () => {
  const home = await mkdtemp(path.join(tempRoot, 'cospace-dev-skill-'));
  try {
    const elsewhere = path.join(home, 'elsewhere');
    await mkdir(elsewhere);
    await symlink(elsewhere, path.join(home, '.workbuddy'));
    const results = await sync(home, true);
    assert.deepEqual(
      results.map((result) => [result.state, result.outcome]),
      [['unsafe', 'left-alone']],
    );
    assert.deepEqual(await readdir(elsewhere), []);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('never creates an install that is not there', async () => {
  const home = await mkdtemp(path.join(tempRoot, 'cospace-dev-skill-'));
  try {
    const results = await sync(home, true);
    assert.deepEqual(
      results.map((result) => [result.state, result.outcome]),
      [['missing', 'left-alone']],
    );
    await assert.rejects(stat(skillDirectoryForAgent('workbuddy', home)));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('refreshInstalledSkills reports only the Agents it changed', async () => {
  await withInstalledCopy('an older CoSpace skill\n', {}, async (copy) => {
    assert.deepEqual(await refreshInstalledSkills(desired, { homeDirectory: copy.home }), [
      'workbuddy',
    ]);
    assert.deepEqual(await refreshInstalledSkills(desired, { homeDirectory: copy.home }), []);
    assert.equal(await readFile(copy.skillFile, 'utf8'), desired);
  });
});

test('dev:skill parses its Agent, check and listing options', () => {
  assert.deepEqual(parseDevSkillOptions([]), {
    kind: 'run',
    agents: [
      'workbuddy',
      'claude-code',
      'codex',
      'cursor',
      'gemini-cli',
      'github-copilot',
      'cline',
      'windsurf',
      'opencode',
    ],
    apply: true,
    listMissing: false,
  });
  assert.deepEqual(parseDevSkillOptions(['--check']), {
    kind: 'run',
    agents: [
      'workbuddy',
      'claude-code',
      'codex',
      'cursor',
      'gemini-cli',
      'github-copilot',
      'cline',
      'windsurf',
      'opencode',
    ],
    apply: false,
    listMissing: false,
  });
  assert.deepEqual(parseDevSkillOptions(['--agent', 'workbuddy', '--all']), {
    kind: 'run',
    agents: ['workbuddy'],
    apply: true,
    listMissing: true,
  });
  assert.deepEqual(parseDevSkillOptions(['--agent=claude-code']), {
    kind: 'run',
    agents: ['claude-code'],
    apply: true,
    listMissing: false,
  });
  assert.equal(parseDevSkillOptions(['--help']).kind, 'help');
});

test('dev:skill rejects unusable arguments', () => {
  assert.equal(parseDevSkillOptions(['--agent']).kind, 'error');
  assert.equal(parseDevSkillOptions(['--agent=']).kind, 'error');
  assert.equal(parseDevSkillOptions(['--agent', 'unknown-agent']).kind, 'error');
  assert.equal(parseDevSkillOptions(['--agent', 'workbuddy', '--agent', 'cursor']).kind, 'error');
  assert.equal(parseDevSkillOptions(['--watch']).kind, 'error');
});

test(
  'development isolates the browser, MCP and Skill and guards explicit restoration',
  { skip: process.platform === 'win32' },
  async (t) => {
    const home = await realpath(await mkdtemp('/tmp/dev-test-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const script = path.join(home, 'scripts/configure-workbuddy-browser-mcp.mts');
    const binary = path.join(home, 'apps/cospace-companion/target/release/cospace-companion');
    const config = path.join(home, '.workbuddy/mcp.json');
    const skill = path.join(skillDirectoryForAgent('workbuddy', home), 'SKILL.md');
    const [browser] = browserHostLocations(process.platform, {}, home);
    assert.ok(browser);
    const host = path.join(browser.directory, 'com.cospace.review_bridge.json');
    for (const file of [script, binary, config, skill, host])
      await mkdir(path.dirname(file), { recursive: true });
    await copyFile('scripts/configure-workbuddy-browser-mcp.mts', script);
    await mkdir(path.join(home, 'scripts/lib'), { recursive: true });
    await symlink(path.resolve('node_modules'), path.join(home, 'node_modules'));
    await copyFile(
      'scripts/lib/browser-extension-dev-session.mts',
      path.join(home, 'scripts/lib/browser-extension-dev-session.mts'),
    );
    await copyFile(
      'scripts/lib/browser-extension-dev-host.mts',
      path.join(home, 'scripts/lib/browser-extension-dev-host.mts'),
    );
    await copyFile(
      'scripts/lib/browser-extension-dev-agent-mcp.mts',
      path.join(home, 'scripts/lib/browser-extension-dev-agent-mcp.mts'),
    );
    await symlink(path.resolve('packages'), path.join(home, 'packages'));
    await symlink(
      path.resolve('apps/browser-extension'),
      path.join(home, 'apps/browser-extension'),
    );
    const initial = '{"mcpServers":{"cospace":{"args":["custom"]}}}';
    await writeFile(config, initial);
    await writeFile(host, 'managed');
    await writeFile(skill, 'edited');
    const longMacTemp = '/var/folders/aa/bbbbbbbbbbbbbbbbbbbb/T';
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [script, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: path.join(home, '.config'),
          TMPDIR: longMacTemp,
        },
      });
    assert.notEqual(run().status, 0);
    await symlink(process.execPath, binary);
    let devHome = '';
    for (let i = 0; i < 2; i++) {
      const result = run();
      assert.equal(result.status, 0, result.stderr);
      const dir = result.stdout.trim();
      assert.equal(dir, extensionDevHomePath(home));
      assert.ok(dir.startsWith('/tmp/cospace-dev-'));
      assert.ok(
        Buffer.byteLength(path.join(dir, '.cospace-browser-bridge/dev/bridge.sock')) < 104,
        'development IPC socket path must fit the Unix socket limit',
      );
      if (devHome) assert.equal(dir, devHome);
      else {
        devHome = dir;
        t.after(() => rm(dir, { recursive: true, force: true }));
      }
      assert.equal(
        await readFile(path.join(dir, '.workbuddy/skills/cospace-review/SKILL.md'), 'utf8'),
        desired,
      );
      for (const relative of [
        '.workbuddy/mcp.json',
        '.claude.json',
        '.cursor/mcp.json',
        '.codex/config.toml',
        `chrome/NativeMessagingHosts/${DEBUG_NATIVE_HOST_NAME}.json`,
      ])
        assert.ok(
          (await readFile(path.join(dir, relative), 'utf8')).includes(path.join(dir, 'companion')),
        );
      assert.ok(
        (await readFile(path.join(dir, '.codex/config.toml'), 'utf8')).includes(
          '[mcp_servers."cospace-browser-test"]',
        ),
      );
      const hostManifest = JSON.parse(
        await readFile(
          path.join(dir, 'chrome/NativeMessagingHosts', `${DEBUG_NATIVE_HOST_NAME}.json`),
          'utf8',
        ),
      ) as { name?: unknown };
      assert.equal(hostManifest.name, DEBUG_NATIVE_HOST_NAME);
      const launcher = await readFile(path.join(dir, 'companion'), 'utf8');
      assert.ok(launcher.includes(`COSPACE_AGENT_HOME='${home}'`));
      assert.ok(launcher.includes(`COSPACE_DEV_CONFIGURE_SCRIPT='${script}'`));
      assert.ok(launcher.includes('COSPACE_DEV_SESSION='));
      assert.ok(launcher.includes(extensionDevSessionPath(home)));
      assert.equal(await readFile(config, 'utf8'), initial);
    }
    // The watcher has not published an active HOME yet: refuse to touch the
    // personal WorkBuddy config, including during an initial build.
    assert.notEqual(run('--workbuddy').status, 0);
    assert.equal(await readFile(config, 'utf8'), initial);

    const session = await startExtensionDevSession(home);
    t.after(() => stopExtensionDevSession(session));
    // A fresh session lease alone is not ready: the Host registration and its
    // matching ready record must both exist.
    assert.notEqual(run('--workbuddy').status, 0);
    assert.equal(await readFile(config, 'utf8'), initial);
    await writeActiveExtensionDevHome(session, devHome);
    // A ready record from the previous session cannot authorize a restart.
    const readyPath = extensionDevActiveHomePath(home);
    const stale = await readFile(readyPath);
    const restartedSession = await startExtensionDevSession(home);
    await assert.rejects(readFile(readyPath), { code: 'ENOENT' });
    await writeFile(readyPath, stale);
    t.after(() => stopExtensionDevSession(restartedSession));
    assert.notEqual(run('--workbuddy').status, 0);
    assert.equal(await readFile(config, 'utf8'), initial);
    await writeActiveExtensionDevHome(restartedSession, devHome);
    assert.equal(run('--workbuddy').status, 0);
    const configured = JSON.parse(await readFile(config, 'utf8')) as {
      mcpServers?: Record<string, { command?: unknown }>;
    };
    assert.equal(
      configured.mcpServers?.['cospace-browser-test']?.command,
      path.join(devHome, 'companion'),
    );
    const registeredHost = JSON.parse(
      await readFile(
        path.join(devHome, 'chrome/NativeMessagingHosts', `${DEBUG_NATIVE_HOST_NAME}.json`),
        'utf8',
      ),
    ) as { path?: unknown };
    assert.equal(registeredHost.path, configured.mcpServers?.['cospace-browser-test']?.command);
    // The generic agent flag uses the same backup/restore flow for Codex TOML.
    const codexConfig = path.join(home, '.codex/config.toml');
    const codexInitial =
      '# keep this comment\n[mcp_servers.cospace]\ncommand = "/opt/cospace-companion"\nargs = ["mcp", "--agent", "codex"]\n\n[mcp_servers.other]\ncommand = "/opt/other"\n';
    await mkdir(path.dirname(codexConfig), { recursive: true });
    await writeFile(codexConfig, codexInitial);
    assert.equal(run('--agent', 'codex').status, 0);
    const codexConfigured = await readFile(codexConfig, 'utf8');
    assert.ok(codexConfigured.startsWith(codexInitial));
    assert.ok(codexConfigured.includes('[mcp_servers."cospace-browser-test"]'));
    assert.ok(codexConfigured.includes(path.join(devHome, 'companion')));
    assert.notEqual(run('--agent', 'codex').status, 0);
    assert.equal(run('--restore', '--agent', 'codex').status, 0);
    assert.equal(await readFile(codexConfig, 'utf8'), codexInitial);
    // Re-running setup (as on a watcher restart) keeps the same stable HOME
    // and launcher, so the configured WorkBuddy command stays aligned.
    const launcherBefore = await readFile(path.join(devHome, 'companion'), 'utf8');
    const restarted = run();
    assert.equal(restarted.status, 0, restarted.stderr);
    assert.equal(restarted.stdout.trim(), devHome);
    assert.equal(await readFile(path.join(devHome, 'companion'), 'utf8'), launcherBefore);
    assert.notEqual(run('--workbuddy').status, 0);
    assert.equal(run('--restore').status, 0);
    assert.equal(await readFile(config, 'utf8'), initial);
    assert.equal(run('--workbuddy').status, 0);
    await writeFile(config, 'user edit');
    assert.notEqual(run('--restore').status, 0);
    assert.equal(await readFile(config, 'utf8'), 'user edit');
    assert.equal(await readFile(host, 'utf8'), 'managed');
    assert.equal(await readFile(skill, 'utf8'), 'edited');
  },
);

test(
  'isolated rebuild updates only managed development fields for JSON and TOML',
  { skip: process.platform === 'win32' },
  async (t) => {
    const devHome = await mkdtemp(path.join(tempRoot, 'cospace-dev-field-owner-'));
    t.after(() => rm(devHome, { recursive: true, force: true }));
    const launcherA = path.join(devHome, 'companion-a');
    const launcherB = path.join(devHome, 'companion-b');
    await prepareIsolatedAgentConfigs(devHome, launcherA);
    const claudePath = agentConfigPath(devHome, 'claude-code');
    const claude = JSON.parse(await readFile(claudePath, 'utf8')) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    const claudeEntryFixture = claude.mcpServers[DEV_SERVER_NAME];
    assert.ok(claudeEntryFixture);
    claudeEntryFixture.env = { CLIENT_SETTING: 'keep' };
    await writeFile(claudePath, JSON.stringify(claude, null, 2) + '\n');
    const claudeBytes = await readFile(claudePath, 'utf8');

    const codexPath = agentConfigPath(devHome, 'codex');
    const codexBytes = (await readFile(codexPath, 'utf8')) + 'env = { CLIENT_SETTING = "keep" }\n';
    await writeFile(codexPath, codexBytes);
    parseToml(codexBytes);

    // Same launcher: leave both files untouched, including client options inside the entry.
    await prepareIsolatedAgentConfigs(devHome, launcherA);
    assert.equal(await readFile(claudePath, 'utf8'), claudeBytes);
    assert.equal(await readFile(codexPath, 'utf8'), codexBytes);

    // New launcher: update only command/args and keep the client option.
    await prepareIsolatedAgentConfigs(devHome, launcherB);
    const updatedClaude = JSON.parse(await readFile(claudePath, 'utf8')) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    const claudeEntry = updatedClaude.mcpServers[DEV_SERVER_NAME];
    assert.ok(claudeEntry);
    assert.equal(claudeEntry.command, launcherB);
    assert.deepEqual(claudeEntry.args, ['mcp', '--agent', 'claude-code']);
    assert.deepEqual(claudeEntry.env, { CLIENT_SETTING: 'keep' });
    const updatedCodex = parseToml(await readFile(codexPath, 'utf8')) as {
      mcp_servers: Record<string, Record<string, unknown>>;
    };
    const codexEntry = updatedCodex.mcp_servers[DEV_SERVER_NAME];
    assert.ok(codexEntry);
    assert.equal(codexEntry.command, launcherB);
    assert.deepEqual(codexEntry.args, ['mcp', '--agent', 'codex']);
    assert.equal(JSON.stringify(codexEntry.env), JSON.stringify({ CLIENT_SETTING: 'keep' }));
  },
);

test(
  'development agent setup restores daily configs and preserves concurrent edits',
  { skip: process.platform === 'win32' },
  async (t) => {
    const devHome = await mkdtemp(path.join(tempRoot, 'cospace-dev-agent-home-'));
    const realHome = await mkdtemp(path.join(tempRoot, 'cospace-real-agent-home-'));
    t.after(() => rm(devHome, { recursive: true, force: true }));
    t.after(() => rm(realHome, { recursive: true, force: true }));
    const launcher = path.join(devHome, 'companion');
    await writeFile(launcher, '#!/bin/sh\n', { mode: 0o700 });
    await prepareIsolatedAgentConfigs(devHome, launcher);
    for (const agent of DEV_AGENT_IDS) {
      const isolated = await readFile(agentConfigPath(devHome, agent), 'utf8');
      assert.ok(isolated.includes(launcher));
      assert.ok(isolated.includes(DEV_SERVER_NAME));
    }
    // Client settings written to the isolated profile survive watcher rebuilds.
    const isolatedClaude = agentConfigPath(devHome, 'claude-code');
    const claudeSettings = JSON.parse(await readFile(isolatedClaude, 'utf8')) as {
      theme?: string;
      mcpServers: Record<string, unknown>;
    };
    await writeFile(
      isolatedClaude,
      JSON.stringify(
        {
          ...claudeSettings,
          theme: 'dark',
          mcpServers: { ...claudeSettings.mcpServers, thirdParty: { command: '/opt/third' } },
        },
        null,
        2,
      ) + '\n',
    );
    const isolatedCodex = agentConfigPath(devHome, 'codex');
    const codexWithClient = `${await readFile(isolatedCodex, 'utf8')}\n[client]\ntheme = "dark"\n`;
    await writeFile(isolatedCodex, codexWithClient);
    await prepareIsolatedAgentConfigs(devHome, launcher);
    const rebuiltClaude = JSON.parse(await readFile(isolatedClaude, 'utf8')) as {
      theme?: string;
      mcpServers: Record<string, { command?: string }>;
    };
    assert.equal(rebuiltClaude.theme, 'dark');
    assert.equal(rebuiltClaude.mcpServers.thirdParty?.command, '/opt/third');
    assert.equal(rebuiltClaude.mcpServers[DEV_SERVER_NAME]?.command, launcher);
    assert.equal(await readFile(isolatedCodex, 'utf8'), codexWithClient);
    // A stale owned TOML entry is updated without dropping client settings.
    await writeFile(isolatedCodex, codexWithClient.replace(launcher, '/tmp/old-dev/companion'));
    await prepareIsolatedAgentConfigs(devHome, launcher);
    const rebuiltCodex = await readFile(isolatedCodex, 'utf8');
    assert.ok(rebuiltCodex.includes(launcher));
    assert.ok(rebuiltCodex.includes('[client]\ntheme = "dark"'));

    // Existing daily configs keep their exact bytes through backup and restore.
    const codexConfig = agentConfigPath(realHome, 'codex');
    await mkdir(path.dirname(codexConfig), { recursive: true });
    const codexOriginal =
      '# keep this comment\n[mcp_servers.cospace]\ncommand = "/opt/cospace-companion"\nargs = ["mcp", "--agent", "codex"]\n\n[mcp_servers.other]\ncommand = "/opt/other"\n';
    await writeFile(codexConfig, codexOriginal);
    const workbuddyConfig = agentConfigPath(realHome, 'workbuddy');
    await mkdir(path.dirname(workbuddyConfig), { recursive: true });
    const workbuddyOriginal =
      '{\n  "mcpServers": {\n    "cospace": { "command": "/opt/cospace-companion", "args": ["mcp", "--agent", "workbuddy"] },\n    "other": { "command": "/opt/other" }\n  }\n}\n';
    await writeFile(workbuddyConfig, workbuddyOriginal);

    await configureDailyAgent({ home: realHome, agent: 'codex', launcher });
    const codexParsed = parseToml(await readFile(codexConfig, 'utf8')) as {
      mcp_servers: Record<string, { command: string; args: string[] }>;
    };
    assert.equal(codexParsed.mcp_servers[DEV_SERVER_NAME]?.command, launcher);
    assert.deepEqual(codexParsed.mcp_servers[DEV_SERVER_NAME]?.args, ['mcp', '--agent', 'codex']);
    assert.equal(codexParsed.mcp_servers.cospace?.command, '/opt/cospace-companion');
    assert.equal(codexParsed.mcp_servers.other?.command, '/opt/other');
    await configureDailyAgent({ home: realHome, agent: 'workbuddy', launcher });
    const workbuddyParsed = JSON.parse(await readFile(workbuddyConfig, 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    assert.equal(workbuddyParsed.mcpServers[DEV_SERVER_NAME]?.command, launcher);
    assert.equal(workbuddyParsed.mcpServers.cospace?.command, '/opt/cospace-companion');
    assert.equal(workbuddyParsed.mcpServers.other?.command, '/opt/other');
    await assert.rejects(configureDailyAgent({ home: realHome, agent: 'codex', launcher }));

    // Stopping the watcher removes the launcher; restore still brings back the original bytes.
    await rm(launcher);
    await restoreDailyAgent({ home: realHome, agent: 'codex' });
    await restoreDailyAgent({ home: realHome, agent: 'workbuddy' });
    assert.equal(await readFile(codexConfig, 'utf8'), codexOriginal);
    assert.equal(await readFile(workbuddyConfig, 'utf8'), workbuddyOriginal);
    await assert.rejects(stat(`${codexConfig}.cospace-debug`));
    await assert.rejects(stat(`${workbuddyConfig}.cospace-debug`));

    // A missing original config can be added and then restored to absence.
    const cursorConfig = agentConfigPath(realHome, 'cursor');
    await assert.rejects(stat(cursorConfig));
    await configureDailyAgent({ home: realHome, agent: 'cursor', launcher });
    const cursorParsed = JSON.parse(await readFile(cursorConfig, 'utf8')) as {
      mcpServers: Record<string, { command?: string }>;
    };
    assert.equal(cursorParsed.mcpServers[DEV_SERVER_NAME]?.command, launcher);
    await restoreDailyAgent({ home: realHome, agent: 'cursor' });
    await assert.rejects(stat(cursorConfig));
    await assert.rejects(stat(`${cursorConfig}.cospace-debug`));

    // An inline TOML table cannot safely take an appended subtable; reject it
    // without changing the file or leaving a blocking backup directory.
    const inlineToml =
      'mcp_servers = { cospace = { command = "/opt/cospace-companion", args = ["mcp", "--agent", "codex"] }, other = { command = "/opt/other" } }\n';
    parseToml(inlineToml);
    await writeFile(codexConfig, inlineToml);
    await assert.rejects(configureDailyAgent({ home: realHome, agent: 'codex', launcher }), /TOML/);
    assert.equal(await readFile(codexConfig, 'utf8'), inlineToml);
    await assert.rejects(stat(`${codexConfig}.cospace-debug`));
    await writeFile(codexConfig, codexOriginal);

    // A concurrent edit is never overwritten; the backup remains for manual removal.
    await configureDailyAgent({ home: realHome, agent: 'codex', launcher });
    await writeFile(codexConfig, (await readFile(codexConfig, 'utf8')) + '# parallel edit\n');
    await assert.rejects(restoreDailyAgent({ home: realHome, agent: 'codex' }), /changed/);
    assert.ok((await readFile(codexConfig, 'utf8')).includes('# parallel edit'));
    assert.equal(await readFile(`${codexConfig}.cospace-debug/original`, 'utf8'), codexOriginal);
  },
);
