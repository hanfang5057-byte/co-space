import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  agentRows,
  agentSummary,
  assistantPhase,
  promptKind,
  setupView,
} from '../apps/browser-extension/popup-model.ts';

test('the setup prompt never asks for a download when the connector answers', () => {
  assert.equal(promptKind({ updateRequired: false, connectorOnline: false }), 'install');
  assert.equal(promptKind({ updateRequired: false, connectorOnline: true }), 'configure');
  // A pending upgrade outranks both, because the binary does have to be replaced.
  assert.equal(promptKind({ updateRequired: true, connectorOnline: true }), 'update');
  assert.equal(promptKind({ updateRequired: true, connectorOnline: false }), 'update');
});

test('a closed Agent reads as configured, not as never configured', () => {
  const now = 1_000_000_000;
  const session = {
    instanceId: 'a',
    agent: 'claude-code',
    companionVersion: '0.3.6',
    lastSeenAt: now,
  };
  assert.equal(assistantPhase({ sessions: [session], lastSession: null, now }), 'online');
  // The Agent was closed: no live session, but this machine has connected before.
  assert.equal(assistantPhase({ sessions: [], lastSession: { at: now - 1000 }, now }), 'idle');
  assert.equal(assistantPhase({ sessions: [], lastSession: null, now }), 'unconfigured');
  // A record older than the window stops claiming the machine is configured.
  const stale = now - 31 * 24 * 60 * 60 * 1000;
  assert.equal(assistantPhase({ sessions: [], lastSession: { at: stale }, now }), 'unconfigured');
});

test('the manage page only calls a genuinely fresh state first-run', () => {
  const fresh = {
    bridge: 'offline' as const,
    development: false,
    failure: 'HOST_NOT_FOUND',
    phase: 'unconfigured' as const,
    hostVersion: null,
    hasUpdateStatus: false,
    hasSessions: false,
    history: 'absent' as const,
  };
  assert.equal(setupView(fresh), 'first-run');
  assert.equal(setupView({ ...fresh, bridge: 'checking' }), 'unknown');
  assert.equal(setupView({ ...fresh, development: true }), 'unknown');
  for (const failure of [undefined, 'HOST_FORBIDDEN', 'HOST_START_FAILED', 'HOST_UNAVAILABLE'])
    assert.equal(setupView({ ...fresh, failure }), 'unknown');
  assert.equal(setupView({ ...fresh, bridge: 'online' }), 'normal');
  assert.equal(setupView({ ...fresh, bridge: 'attention' }), 'unknown');
  for (const history of ['present', 'unknown'] as const)
    assert.equal(setupView({ ...fresh, history }), 'unknown');
  assert.equal(setupView({ ...fresh, hasSessions: true }), 'unknown');
  assert.equal(setupView({ ...fresh, hostVersion: '0.3.7' }), 'unknown');
  assert.equal(setupView({ ...fresh, hasUpdateStatus: true }), 'unknown');
  assert.equal(setupView({ ...fresh, phase: 'idle' }), 'unknown');
});

test('manage rows prefer live sessions, then configured, then the rest', () => {
  const agents = [
    { id: 'claude-code', installed: true, configured: true, labelled: true },
    { id: 'codex', installed: true, configured: true, labelled: false },
    { id: 'cursor', installed: true, configured: false, labelled: false },
  ];
  const rows = agentRows(agents, [
    { instanceId: 'a', agent: 'claude-code', companionVersion: '0.3.6', lastSeenAt: 0 },
  ]);
  assert.deepEqual(rows, [
    { id: 'claude-code', state: 'online', companionVersion: '0.3.6' },
    { id: 'codex', state: 'idle', companionVersion: null },
    { id: 'cursor', state: 'unconfigured', companionVersion: null },
  ]);
  assert.deepEqual(agentSummary(rows), { total: 3, active: 1, unconfigured: 1 });
});

test('the summary counts the same rows when a live session conflicts with the inventory', () => {
  const agents = [
    { id: 'codex', installed: true, configured: false, labelled: false },
    { id: 'cursor', installed: true, configured: false, labelled: false },
  ];
  const rows = agentRows(agents, [
    { instanceId: 'a', agent: 'codex', companionVersion: '0.3.6', lastSeenAt: 0 },
  ]);
  assert.deepEqual(rows, [
    { id: 'codex', state: 'online', companionVersion: '0.3.6' },
    { id: 'cursor', state: 'unconfigured', companionVersion: null },
  ]);
  assert.deepEqual(agentSummary(rows), { total: 2, active: 1, unconfigured: 1 });
});

test('development prompts explain TOML, isolated profile and restore in both languages', async () => {
  for (const language of ['en', 'zh'] as const) {
    const catalog = JSON.parse(
      await readFile(`packages/locales/extension/${language}.json`, 'utf8'),
    ) as Record<string, string>;
    const generic = catalog['popup.prompt.developmentConfigureText'] ?? '';
    const codex = catalog['popup.prompt.developmentConfigureCodexText'] ?? '';
    for (const text of [generic, codex])
      for (const fragment of [
        '<dev-home>',
        '<configure-script>',
        '--restore',
        'cospace-browser-test',
      ])
        assert.ok(text.includes(fragment), `${language} development prompt is missing ${fragment}`);
    for (const fragment of ['TOML', 'mcpServers', '--agent', '<executable>'])
      assert.ok(
        generic.includes(fragment),
        `${language} generic dev prompt is missing ${fragment}`,
      );
    for (const fragment of [
      '[mcp_servers."cospace-browser-test"]',
      'command = "<executable>"',
      'args = ["mcp", "--agent", "codex"]',
      '--agent codex',
    ])
      assert.ok(codex.includes(fragment), `${language} Codex dev prompt is missing ${fragment}`);
  }
});

test('install, update and configure prompts keep the full MCP handoff in both languages', async () => {
  const requiredFragments = {
    en: [
      'mcpServers',
      'does not modify an existing mcp.json',
      'keeping other servers',
      'restart the assistant',
      'confirm the assistant chip is online',
      'still unconfigured',
    ],
    zh: [
      'mcpServers',
      '不会修改现有的 mcp.json',
      '保留其他服务器',
      '重启助手',
      '确认「AI 助手」显示在线',
      '仍未配置',
    ],
  } as const;
  for (const language of ['en', 'zh'] as const) {
    const catalog = JSON.parse(
      await readFile(`packages/locales/extension/${language}.json`, 'utf8'),
    ) as Record<string, string>;
    const texts = {
      install: catalog['popup.prompt.text'] ?? '',
      update: catalog['popup.prompt.updateText'] ?? '',
      configure: catalog['popup.prompt.configureText'] ?? '',
    };
    for (const [kind, text] of Object.entries(texts)) {
      assert.ok(text, `${language} ${kind} prompt must exist`);
      assert.ok(
        text.includes('{extensionId}'),
        `${language} ${kind} must resolve the extension id`,
      );
      assert.ok(
        text.includes('--extension-id {extensionId}'),
        `${language} ${kind} must include flags`,
      );
      assert.ok(text.includes('--agent'), `${language} ${kind} must include the Agent flag`);
      for (const fragment of requiredFragments[language])
        assert.ok(
          text.toLowerCase().includes(fragment.toLowerCase()),
          `${language} ${kind} is missing ${fragment}`,
        );
      if (kind === 'configure') {
        assert.ok(text.includes('install-host'), `${language} ${kind} must print the config`);
        assert.ok(
          text
            .toLowerCase()
            .includes(language === 'en' ? 'register the browser bridge' : '注册浏览器桥接'),
          `${language} ${kind} must say install-host registers the browser bridge`,
        );
        assert.equal(
          text.toLowerCase().includes('prints only'),
          false,
          `${language} ${kind} must not claim install-host only prints`,
        );
        assert.equal(
          text.includes('只打印'),
          false,
          `${language} ${kind} must not claim install-host only prints`,
        );
      } else {
        assert.ok(text.includes('install.sh'), `${language} ${kind} must include install.sh`);
        assert.ok(text.includes('install.ps1'), `${language} ${kind} must include install.ps1`);
        assert.ok(text.includes(`-ExtensionId '{extensionId}'`));
      }
    }
    const update = texts.update;
    assert.ok(update.includes('upgrade') || update.includes('升级'));
    assert.ok(texts.configure.includes('cospace-companion doctor'));
    assert.equal(texts.install.includes('install-host'), false);
    assert.equal(texts.update.includes('install-host'), false);
  }
  for (const installer of ['install/install.sh', 'install/install.ps1']) {
    const script = await readFile(installer, 'utf8');
    assert.match(
      script,
      /does not modify an existing mcp\.json/,
      `${installer} must say it leaves existing MCP config alone`,
    );
    assert.match(script, /Next steps:/, `${installer} must print the manual next steps`);
  }
});
