import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isVersionMetadataOnlyChange } from '../scripts/trigger-site-deploy.mts';

const root = path.resolve(import.meta.dirname, '..');
const script = path.join(root, 'scripts/trigger-site-deploy.mts');
const repository = 'hanfang5057-byte/co-space';
const commit = 'a'.repeat(40);
const beforeCommit = 'd'.repeat(40);
const annotatedTagSha = 'b'.repeat(40);

interface ServerState {
  expectedTag: string;
  expectedCommit: string;
  tagRefStatus: number;
  tagRefType: string;
  tagObjectTarget: string;
  compareStatus: number;
  compareFiles: unknown[];
  compareRequests: string[];
  hookStatus: number;
  hookDelayMs: number;
  hookRequests: { method?: string; url?: string }[];
}

const siteChangeFiles = [
  {
    filename: 'apps/site/styles.css',
    status: 'modified',
    patch: '@@ -1,1 +1,1 @@\n-body { color: red; }\n+body { color: blue; }',
  },
];

function versionMetadataFiles(): unknown[] {
  return [
    {
      filename: 'release/npm-version.json',
      status: 'modified',
      patch: '@@ -1,3 +1,3 @@\n {\n-  "version": "0.3.6"\n+  "version": "0.3.7"\n }',
    },
    {
      filename: 'adapters/dsh/package.json',
      status: 'modified',
      patch:
        '@@ -1,5 +1,5 @@\n {\n   "name": "dsh-plugin-space",\n-  "version": "0.3.6",\n+  "version": "0.3.7",\n   "private": true,',
    },
    {
      filename: 'adapters/dsh/adapter.json',
      status: 'modified',
      patch:
        '@@ -1,4 +1,4 @@\n {\n   "id": "dsh",\n-  "version": "0.3.6",\n+  "version": "0.3.7",\n   "contractVersion": 2,',
    },
    {
      filename: 'package-lock.json',
      status: 'modified',
      patch:
        '@@ -50,7 +50,7 @@\n     },\n     "adapters/dsh": {\n       "name": "dsh-plugin-space",\n-      "version": "0.3.6",\n+      "version": "0.3.7",\n       "license": "MIT",\n       "dependencies": {',
    },
    {
      filename: 'adapters/dsh/README.md',
      status: 'modified',
      patch:
        '@@ -7,7 +7,7 @@\n ## Install\n \n-- **CLI**: ... Version 0.3.6 is installable with `dsh plugin add dsh-plugin-space@0.3.6` once it is published.\n+- **CLI**: ... Version 0.3.7 is installable with `dsh plugin add dsh-plugin-space@0.3.7` once it is published.\n \n Requires DSH `0.2.3-alpha.2` or later.',
    },
    {
      filename: 'apps/site/Site.tsx',
      status: 'modified',
      patch:
        "@@ -15,7 +15,7 @@\n-const DSH_INSTALL_COMMAND = 'dsh plugin add dsh-plugin-space@0.3.6';\n+const DSH_INSTALL_COMMAND = 'dsh plugin add dsh-plugin-space@0.3.7';",
    },
  ];
}

function createState(): ServerState {
  return {
    expectedTag: 'companion-v0.3.7',
    expectedCommit: commit,
    tagRefStatus: 200,
    tagRefType: 'tag',
    tagObjectTarget: commit,
    compareStatus: 200,
    compareFiles: siteChangeFiles,
    compareRequests: [],
    hookStatus: 200,
    hookDelayMs: 0,
    hookRequests: [],
  };
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(body));
}

async function withServer(run: (base: string, state: ServerState) => Promise<void>) {
  const state = createState();
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const tagPrefix = `/repos/${repository}/git/ref/tags/`;
    const objectPrefix = `/repos/${repository}/git/tags/`;
    const comparePrefix = `/repos/${repository}/compare/`;
    if (url.pathname.startsWith(comparePrefix)) {
      state.compareRequests.push(url.pathname);
      if (state.compareStatus !== 200) {
        json(response, state.compareStatus, { message: 'compare failed' });
        return;
      }
      json(response, 200, { files: state.compareFiles });
      return;
    }
    if (url.pathname.startsWith(tagPrefix)) {
      if (state.tagRefStatus !== 200) {
        json(response, state.tagRefStatus, { message: 'not found' });
        return;
      }
      const tag = decodeURIComponent(url.pathname.slice(tagPrefix.length));
      if (tag !== state.expectedTag) {
        json(response, 404, { message: 'not found' });
        return;
      }
      json(response, 200, {
        ref: `refs/tags/${tag}`,
        object: { type: state.tagRefType, sha: annotatedTagSha },
      });
      return;
    }
    if (url.pathname.startsWith(objectPrefix)) {
      json(response, 200, {
        tag: state.expectedTag,
        object: { type: 'commit', sha: state.tagObjectTarget },
      });
      return;
    }
    if (url.pathname === '/hook') {
      state.hookRequests.push({ method: request.method, url: request.url });
      const finish = () => {
        if (response.writableEnded) return;
        response.statusCode = state.hookStatus;
        response.end('hook');
      };
      if (state.hookDelayMs > 0) setTimeout(finish, state.hookDelayMs);
      else finish();
      return;
    }
    json(response, 404, { message: 'unknown route' });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('server did not bind');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    await run(base, state);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function releaseEvent(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    repository: { full_name: repository },
    workflow_run: {
      name: 'Release: Companion',
      path: '.github/workflows/publish-companion.yml',
      event: 'push',
      conclusion: 'success',
      head_branch: 'companion-v0.3.7',
      head_sha: commit,
      head_repository: { full_name: repository },
      ...overrides,
    },
  };
}

function manualEvent(overrides: Record<string, unknown> = {}) {
  return { repository: { full_name: repository }, ...overrides };
}

function pushEvent(overrides: Record<string, unknown> = {}) {
  return {
    repository: { full_name: repository },
    ref: 'refs/heads/main',
    before: beforeCommit,
    after: commit,
    ...overrides,
  };
}

async function runTrigger(
  directory: string,
  base: string,
  options: {
    event: unknown;
    eventName?: string;
    ref?: string;
    refType?: string;
    hookUrl?: string | null;
    timeoutMs?: string;
  },
) {
  const eventPath = path.join(directory, `event-${crypto.randomUUID()}.json`);
  await writeFile(eventPath, JSON.stringify(options.event));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GITHUB_EVENT_NAME: options.eventName ?? 'workflow_run',
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: repository,
    GITHUB_API_URL: base,
    GITHUB_REF: options.ref ?? 'refs/heads/main',
    GITHUB_REF_TYPE: options.refType ?? 'branch',
    GITHUB_TOKEN: '',
    EDGEONE_DEPLOY_TIMEOUT_MS: options.timeoutMs ?? '2000',
  };
  if (options.hookUrl === null) delete env.EDGEONE_DEPLOY_HOOK_URL;
  else env.EDGEONE_DEPLOY_HOOK_URL = options.hookUrl ?? `${base}/hook?token=test-secret-token`;
  const child = spawn(process.execPath, [script], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const status = await new Promise<number | null>((resolve) => child.on('close', resolve));
  return { status, stdout, stderr };
}

test('automatic deployment accepts a successful Companion release and annotated tag', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'site-deploy-trigger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await withServer(async (base, state) => {
    state.expectedTag = 'companion-v0.3.7';
    state.expectedCommit = commit;
    state.hookRequests = [];
    const result = await runTrigger(directory, base, { event: releaseEvent() });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(state.hookRequests, [
      { method: 'POST', url: '/hook?token=test-secret-token' },
    ]);
    assert.match(result.stdout, /after companion-v0\.3\.7 published/u);
    assert.doesNotMatch(`${result.stdout}${result.stderr}`, /test-secret-token/u);
  });
});

test('push deployment accepts only site changes on main', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'site-deploy-trigger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await withServer(async (base, state) => {
    state.hookRequests = [];
    state.compareFiles = siteChangeFiles;
    state.compareStatus = 200;
    const allowed = await runTrigger(directory, base, {
      event: pushEvent(),
      eventName: 'push',
      ref: 'refs/heads/main',
    });
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.deepEqual(state.hookRequests, [
      { method: 'POST', url: '/hook?token=test-secret-token' },
    ]);
    assert.match(allowed.stdout, /after site changes on main/u);
    assert.deepEqual(state.compareRequests, [
      `/repos/${repository}/compare/${beforeCommit}...${commit}`,
    ]);

    for (const [name, event, ref] of [
      ['feature branch event', pushEvent({ ref: 'refs/heads/feature/site' }), 'refs/heads/main'],
      ['feature branch ref', pushEvent(), 'refs/heads/feature/site'],
      ['tag ref', pushEvent(), 'refs/tags/companion-v0.3.7'],
      [
        'wrong repository',
        pushEvent({ repository: { full_name: 'other/co-space' } }),
        'refs/heads/main',
      ],
      ['missing after commit', pushEvent({ after: '' }), 'refs/heads/main'],
      ['malformed after commit', pushEvent({ after: 'abc' }), 'refs/heads/main'],
    ] as const) {
      state.hookRequests = [];
      const result = await runTrigger(directory, base, {
        event,
        eventName: 'push',
        ref,
      });
      assert.notEqual(result.status, 0, `${name} was accepted`);
      assert.equal(state.hookRequests.length, 0, `${name} called the hook`);
      assert.match(result.stderr, /::error::/u);
      assert.doesNotMatch(`${result.stdout}${result.stderr}`, /test-secret-token/u);
    }
  });
});

test('version metadata sync pushes skip the deploy hook', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'site-deploy-trigger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await withServer(async (base, state) => {
    state.compareStatus = 200;
    state.compareFiles = versionMetadataFiles();
    state.hookRequests = [];
    const result = await runTrigger(directory, base, {
      event: pushEvent(),
      eventName: 'push',
      ref: 'refs/heads/main',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(state.hookRequests.length, 0);
    assert.match(
      result.stdout,
      /Skipped EdgeOne Makers deployment after version metadata sync on main/u,
    );
  });
});

test('real lockfile dependency changes still trigger the deploy hook', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'site-deploy-trigger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await withServer(async (base, state) => {
    state.compareStatus = 200;
    state.compareFiles = [
      {
        filename: 'package-lock.json',
        status: 'modified',
        patch:
          '@@ -20,7 +20,7 @@\n     "node_modules/lucide-react": {\n       "version": "1.78.0",\n-      "resolved": "https://registry.npmjs.org/lucide-react/-/lucide-react-1.78.0.tgz",\n+      "resolved": "https://registry.npmjs.org/lucide-react/-/lucide-react-1.79.0.tgz",\n       "integrity": "sha512-old",',
      },
    ];
    state.hookRequests = [];
    const result = await runTrigger(directory, base, {
      event: pushEvent(),
      eventName: 'push',
      ref: 'refs/heads/main',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(state.hookRequests, [
      { method: 'POST', url: '/hook?token=test-secret-token' },
    ]);
    assert.match(result.stdout, /after site changes on main/u);
  });
});

test('version metadata detector accepts version-only edits and rejects other changes', () => {
  assert.equal(isVersionMetadataOnlyChange(versionMetadataFiles()), true);
  assert.equal(
    isVersionMetadataOnlyChange([
      {
        filename: 'release/browser-extension-version.json',
        status: 'modified',
        patch: '@@ -1,3 +1,3 @@\n {\n-  "version": "0.1.9"\n+  "version": "0.1.10"\n }',
      },
      {
        filename: 'apps/browser-extension/manifest.json',
        status: 'modified',
        patch:
          '@@ -1,5 +1,5 @@\n {\n   "manifest_version": 3,\n-  "version": "0.1.9",\n+  "version": "0.1.10",\n   "default_locale": "en",',
      },
      {
        filename: 'apps/browser-extension/version.ts',
        status: 'modified',
        patch:
          "@@ -1,3 +1,3 @@\n // Generated\n-export const BROWSER_EXTENSION_VERSION = '0.1.9';\n+export const BROWSER_EXTENSION_VERSION = '0.1.10';",
      },
    ]),
    true,
  );
  assert.equal(
    isVersionMetadataOnlyChange([
      {
        filename: 'package-lock.json',
        status: 'modified',
        patch:
          '@@ -50,7 +50,7 @@\n     },\n     "adapters/dsh": {\n       "name": "dsh-plugin-space",\n-      "version": "0.3.6",\n+      "version": "0.3.7",\n-      "dependencies": {\n+      "dependencies": {\n-        "zod": "^4.0.0"\n+        "zod": "^4.1.0"\n',
      },
    ]),
    false,
  );
  assert.equal(
    isVersionMetadataOnlyChange([
      {
        filename: 'package-lock.json',
        status: 'modified',
        patch:
          '@@ -10,7 +10,7 @@\n     "node_modules/example": {\n       "version": "1.0.0",\n-      "resolved": "https://example.test/1.0.0.tgz",\n+      "resolved": "https://example.test/1.0.1.tgz",\n       "integrity": "sha512-old",',
      },
    ]),
    false,
  );
  assert.equal(
    isVersionMetadataOnlyChange([
      {
        filename: 'apps/site/Site.tsx',
        status: 'modified',
        patch: '@@ -15,2 +15,2 @@\n-const label = "old";\n+const label = "new";',
      },
    ]),
    false,
  );
  assert.equal(
    isVersionMetadataOnlyChange([
      {
        filename: 'apps/site/copy.tsx',
        status: 'modified',
        patch: '@@ -1,1 +1,1 @@\n-old\n+new',
      },
    ]),
    false,
  );
});

test('automatic deployment rejects untrusted or mismatched runs without calling the hook', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'site-deploy-trigger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await withServer(async (base, state) => {
    const cases: {
      name: string;
      event: unknown;
      expectedTag?: string;
      setup?: () => void;
    }[] = [
      {
        name: 'DSH plugin release',
        expectedTag: 'dsh-v0.3.7',
        event: releaseEvent({
          name: 'Release: DSH plugin',
          path: '.github/workflows/publish-dsh.yml',
          head_branch: 'dsh-v0.3.7',
        }),
      },
      {
        name: 'browser extension release',
        expectedTag: 'extension-v0.1.9',
        event: releaseEvent({
          name: 'Release: Browser extension',
          path: '.github/workflows/publish-browser-extension.yml',
          head_branch: 'extension-v0.1.9',
        }),
      },
      {
        name: 'non-push workflow trigger',
        event: releaseEvent({ event: 'workflow_dispatch' }),
      },
      {
        name: 'failed publisher run',
        event: releaseEvent({ conclusion: 'failure' }),
      },
      {
        name: 'forked head repository',
        event: releaseEvent({ head_repository: { full_name: 'other/co-space' } }),
      },
      {
        name: 'wrong event repository',
        event: { ...releaseEvent(), repository: { full_name: 'other/co-space' } },
      },
      {
        name: 'branch name instead of release tag',
        event: releaseEvent({ head_branch: 'feature/site' }),
      },
      {
        name: 'non-canonical release tag',
        event: releaseEvent({ head_branch: 'companion-v0.3' }),
      },
      {
        name: 'tag does not match publishing workflow',
        event: releaseEvent({
          name: 'Release: Browser extension',
          path: '.github/workflows/publish-browser-extension.yml',
        }),
      },
      {
        name: 'workflow path mismatch',
        event: releaseEvent({ path: '.github/workflows/other.yml' }),
      },
      {
        name: 'lightweight release tag',
        event: releaseEvent(),
        setup: () => {
          state.tagRefType = 'commit';
        },
      },
      {
        name: 'annotated tag points at another commit',
        event: releaseEvent(),
        setup: () => {
          state.tagObjectTarget = 'c'.repeat(40);
        },
      },
      {
        name: 'missing release tag on GitHub',
        event: releaseEvent(),
        setup: () => {
          state.tagRefStatus = 404;
        },
      },
    ];
    for (const testCase of cases) {
      state.expectedTag = testCase.expectedTag ?? 'companion-v0.3.7';
      state.expectedCommit = commit;
      state.tagRefStatus = 200;
      state.tagRefType = 'tag';
      state.tagObjectTarget = commit;
      state.hookRequests = [];
      testCase.setup?.();
      const result = await runTrigger(directory, base, { event: testCase.event });
      assert.notEqual(result.status, 0, `${testCase.name} was accepted`);
      assert.equal(state.hookRequests.length, 0, `${testCase.name} called the hook`);
      assert.match(result.stderr, /::error::/u);
      assert.doesNotMatch(`${result.stdout}${result.stderr}`, /test-secret-token/u);
    }
    state.hookRequests = [];
    const unsupported = await runTrigger(directory, base, {
      event: releaseEvent(),
      eventName: 'pull_request',
    });
    assert.notEqual(unsupported.status, 0);
    assert.equal(state.hookRequests.length, 0);
  });
});

test('deploy workflow paths trigger real site inputs but not a version-only bump', () => {
  const workflow = readFileSync(path.join(root, '.github/workflows/deploy-site.yml'), 'utf8');
  const pathsBlock =
    /  push:\n    branches:\n      - main\n    paths:\n((?:      - '[^']+'\n)+)/u.exec(
      workflow,
    )?.[1];
  assert.ok(pathsBlock, 'deploy-site.yml must define push path filters');
  const patterns = [...pathsBlock.matchAll(/      - '([^']+)'/gu)].map((match) => match[1]);
  assert.ok(patterns.length > 0);
  const matches = (file: string) =>
    patterns.some((pattern) => {
      const source = pattern
        ?.replace(/[.+^${}()|[\]\\]/gu, '\\$&')
        .replaceAll('**', '\u0000')
        .replaceAll('*', '[^/]*')
        .replaceAll('\u0000', '.*');
      return new RegExp(`^${source}$`, 'u').test(file);
    });
  assert.equal(matches('release/npm-version.json'), false);
  assert.equal(matches('apps/site/Site.tsx'), true);
  assert.equal(matches('assets/extension-workbench-zh.png'), true);
  assert.equal(matches('scripts/fetch-companion-assets.mts'), true);
  assert.equal(matches('package.json'), true);
  assert.equal(matches('package-lock.json'), true);
  assert.equal(matches('scripts/verify-dsh-package.mts'), false);
});

test('manual deployment accepts only the trusted main branch', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'site-deploy-trigger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await withServer(async (base, state) => {
    const allowed = await runTrigger(directory, base, {
      event: manualEvent({ ref: 'refs/heads/main', ref_type: 'branch' }),
      eventName: 'workflow_dispatch',
    });
    assert.equal(allowed.status, 0, allowed.stderr);
    assert.equal(state.hookRequests.length, 1);
    assert.match(allowed.stdout, /manual main retry/u);

    for (const [name, ref, refType, event] of [
      ['feature branch', 'refs/heads/feature/x', 'branch', manualEvent()],
      ['release tag', 'refs/tags/dsh-v0.3.7', 'tag', manualEvent()],
      [
        'wrong repository',
        'refs/heads/main',
        'branch',
        { ...manualEvent(), repository: { full_name: 'other/co-space' } },
      ],
    ] as const) {
      state.hookRequests = [];
      const result = await runTrigger(directory, base, {
        event,
        eventName: 'workflow_dispatch',
        ref,
        refType,
      });
      assert.notEqual(result.status, 0, `${name} was accepted`);
      assert.equal(state.hookRequests.length, 0, `${name} called the hook`);
    }
  });
});

test('deploy hook handles success, non-2xx, timeout and missing secret', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'site-deploy-trigger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await withServer(async (base, state) => {
    state.expectedTag = 'companion-v0.3.7';
    state.hookStatus = 204;
    state.hookRequests = [];
    const success = await runTrigger(directory, base, { event: releaseEvent() });
    assert.equal(success.status, 0, success.stderr);
    assert.equal(state.hookRequests.length, 1);

    state.hookStatus = 502;
    state.hookRequests = [];
    const failed = await runTrigger(directory, base, { event: releaseEvent() });
    assert.notEqual(failed.status, 0);
    assert.equal(state.hookRequests.length, 1);
    assert.match(failed.stderr, /HTTP 502/u);
    assert.doesNotMatch(`${failed.stdout}${failed.stderr}`, /test-secret-token/u);

    state.hookStatus = 200;
    state.hookDelayMs = 400;
    state.hookRequests = [];
    const timeout = await runTrigger(directory, base, {
      event: releaseEvent(),
      timeoutMs: '50',
    });
    assert.notEqual(timeout.status, 0);
    assert.equal(state.hookRequests.length, 1);
    assert.match(timeout.stderr, /timed out/u);
    state.hookDelayMs = 0;

    state.hookRequests = [];
    const missing = await runTrigger(directory, base, {
      event: releaseEvent(),
      hookUrl: null,
    });
    assert.notEqual(missing.status, 0);
    assert.equal(state.hookRequests.length, 0);
    assert.match(missing.stderr, /not configured/u);
    assert.doesNotMatch(`${missing.stdout}${missing.stderr}`, /https?:\/\//u);
  });
});
