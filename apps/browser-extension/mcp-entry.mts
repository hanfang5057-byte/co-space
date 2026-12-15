import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdir, chmod, readFile } from 'node:fs/promises';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { SkillCatalog, memorySkillFiles } from '@modelcontextprotocol/server/ext/skills';
import { createMcpServer } from '../../packages/transport-mcp/server.ts';
import { packKernelArguments } from '../../packages/transport-mcp/kernel-bridge.ts';
import { syncManagedSkill } from '../../packages/skill-install/src/index.ts';
import { SKILL_AGENTS, skillDirectoryForAgent } from '../../packages/skill-install/src/index.ts';
import { AGENT_CO_SPACE_VERSION } from '../agent-co-space/version.ts';
import { createId } from '@cospace/id';
import {
  COMPANION_UPDATE_MANIFEST_URL,
  MCP_STATUS_METHOD,
  NATIVE_HOST_REQUEST_ID_PATTERN,
} from '../agent-co-space/native-host-config.ts';

const profile = (process.env.COSPACE_BROWSER_PROFILE || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
const bridgeDir = path.join(os.homedir(), '.cospace-browser-bridge', profile);
const socketPath =
  process.platform === 'win32'
    ? `\\\\.\\pipe\\cospace-browser-${profile}`
    : path.join(bridgeDir, 'bridge.sock');
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const stableVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
await mkdir(bridgeDir, { recursive: true, mode: 0o700 });
if (process.platform !== 'win32') await chmod(bridgeDir, 0o700);

function call(method: string, args: unknown = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let text = '';
    const id = createId();
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      if (!NATIVE_HOST_REQUEST_ID_PATTERN.test(id)) {
        socket.destroy();
        reject(Object.assign(new Error('Invalid bridge request ID.'), { code: 'INVALID_INPUT' }));
        return;
      }
      socket.write(`${JSON.stringify({ id, method, args })}\n`);
    });
    socket.on('data', (chunk) => {
      text += chunk;
      if (Buffer.byteLength(text) > 1024 * 1024) {
        socket.destroy();
        reject(
          Object.assign(new Error('Browser bridge response is too large.'), {
            code: 'RESULT_TOO_LARGE',
          }),
        );
        return;
      }
      const end = text.indexOf('\n');
      if (end < 0) return;
      try {
        const response: unknown = JSON.parse(text.slice(0, end));
        if (!isRecord(response) || response.id !== id) {
          socket.end();
          reject(Object.assign(new Error('Invalid bridge response'), { code: 'INVALID_INPUT' }));
          return;
        }
        socket.end();
        if (response.error !== undefined) {
          if (
            !isRecord(response.error) ||
            typeof response.error.message !== 'string' ||
            typeof response.error.code !== 'string'
          ) {
            reject(Object.assign(new Error('Invalid bridge error'), { code: 'INVALID_INPUT' }));
            return;
          }
          reject(Object.assign(new Error(response.error.message), { code: response.error.code }));
        } else if ('result' in response) resolve(response.result);
        else reject(Object.assign(new Error('Invalid bridge response'), { code: 'INVALID_INPUT' }));
      } catch (error) {
        socket.destroy();
        reject(error);
      }
    });
    socket.setTimeout(15000, () => {
      socket.destroy();
      reject(
        Object.assign(new Error('Browser extension did not respond.'), {
          code: 'EXTENSION_OFFLINE',
        }),
      );
    });
    socket.once('error', () =>
      reject(
        Object.assign(
          new Error(
            'Browser extension is offline. Open the CoSpace extension popup and connect the bridge.',
          ),
          { code: 'EXTENSION_OFFLINE' },
        ),
      ),
    );
  });
}

function proxyCall(method: string | symbol, args: unknown[]) {
  return call(String(method), packKernelArguments(args));
}
const service = new Proxy(
  {},
  {
    get:
      (_target, method: string | symbol) =>
      (...args: unknown[]) =>
        proxyCall(method, args),
  },
);
const collaboration = {
  readInstructions: (docId?: string) => call('readCollaboration', { docId }),
};
const embeddedSkill = await readFile(
  new URL('./skills/cospace-review/SKILL.md', import.meta.url),
  'utf8',
);
const skillDirectories = new Set(SKILL_AGENTS.map((agent) => skillDirectoryForAgent(agent)));
const skillSyncResults = await Promise.all(
  [...skillDirectories].map((directory) =>
    syncManagedSkill(directory, embeddedSkill, { replaceModified: true }).catch(
      () => 'error' as const,
    ),
  ),
);
if (skillSyncResults.includes('error'))
  process.stderr.write(
    'CoSpace could not refresh one or more managed skills; run the installer to repair them.\n',
  );
const skillCatalog = await SkillCatalog.load(
  memorySkillFiles({ 'cospace-review/SKILL.md': embeddedSkill }),
);
const handle = serveStdio(
  () =>
    createMcpServer(service, collaboration, {
      serverVersion: AGENT_CO_SPACE_VERSION,
      skillCatalog,
    }),
  { transport: new StdioServerTransport() },
);
const mcpInstanceId = createId();
const latestVersionCache: { checkedAt: number; version?: string } = { checkedAt: 0 };
async function latestCompanionVersion(): Promise<string | undefined> {
  if (Date.now() - latestVersionCache.checkedAt < 10 * 60 * 1000) return latestVersionCache.version;
  latestVersionCache.checkedAt = Date.now();
  try {
    const response = await fetch(COMPANION_UPDATE_MANIFEST_URL, {
      cache: 'no-store',
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return undefined;
    const value: unknown = await response.json();
    if (isRecord(value) && typeof value.companionVersion === 'string') {
      if (stableVersionPattern.test(value.companionVersion))
        latestVersionCache.version = value.companionVersion;
    }
  } catch {
    // Update checks are best-effort and must not block the MCP server.
  }
  return latestVersionCache.version;
}
async function announceMcpVersion(): Promise<void> {
  try {
    await call(MCP_STATUS_METHOD, {
      instanceId: mcpInstanceId,
      companionVersion: AGENT_CO_SPACE_VERSION,
      ...(latestVersionCache.version ? { latestVersion: latestVersionCache.version } : {}),
      running: true,
    });
  } catch {
    // The bridge or extension may not be running yet; the next heartbeat retries.
  }
}
void announceMcpVersion();
void latestCompanionVersion().then(() => announceMcpVersion());
const mcpStatusHeartbeat = setInterval(() => {
  void latestCompanionVersion().then(() => announceMcpVersion());
}, 60_000);
mcpStatusHeartbeat.unref();
let closing: Promise<void> | undefined;
async function close() {
  if (closing) return closing;
  closing = (async () => {
    clearInterval(mcpStatusHeartbeat);
    try {
      await handle.close();
    } catch {}
  })();
  return closing;
}
process.once('SIGINT', close);
process.once('SIGTERM', close);
process.stdin.once('end', close);
