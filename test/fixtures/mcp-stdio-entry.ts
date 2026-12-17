/**
 * Test-only stdio entry for the shared CoSpace MCP contract. It exercises
 * `createMcpServer` exactly as a host would drive it; it is not part of the
 * shipped DSH plugin, whose agent tools register natively. DSH resource links
 * are injected here to keep the exercised contract close to the plugin's.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMcpServer } from '../../packages/transport-mcp/server.ts';
import { dshSpaceResourceFor } from '../../adapters/dsh/client/resource-reference.ts';
import { createDshLocalSpace } from '../../adapters/dsh/server/local-space.ts';

export function resolveHome(env = process.env) {
  return path.resolve(
    env.DSH_SPACE_HOME || path.join(env.DSH_HOME || path.join(homedir(), '.dsh'), 'space'),
  );
}

export async function startMcpServer({
  home = resolveHome(),
  transport = new StdioServerTransport(),
} = {}) {
  // Drive the same kernel-backed local space the DSH plugin uses, so a stdio
  // contract run cannot exercise a retired storage service.
  const local = createDshLocalSpace({ home });
  const server = createMcpServer(local.toolService, { documentLinkFor: dshSpaceResourceFor });
  process.once('SIGTERM', () => {
    void local.close().finally(() => process.exit(0));
  });
  process.once('SIGINT', () => {
    void local.close().finally(() => process.exit(0));
  });
  await server.connect(transport);
  return { space: local.toolService, server, close: local.close };
}

// A workspace `link:` install exposes this entry through a symlink, so compare
// canonical paths: argv[1] is the link while import.meta.url is the real file.
function isDirectInvocation(argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return realpathSync(path.resolve(argv1)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  await startMcpServer();
}
