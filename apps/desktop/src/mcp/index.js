import { startStdioMcp } from '../../../../packages/local-runtime/src/mcp-client.js';

async function start() {
  const url = process.env.COSPACE_DESKTOP_MCP_URL;
  const rpcToken = process.env.COSPACE_DESKTOP_MCP_RPC_TOKEN;
  const version = process.env.COSPACE_DESKTOP_MCP_VERSION;
  if (!url || !rpcToken || !version) throw new Error('Native Desktop service configuration is missing.');
  await startStdioMcp({ url, rpcToken }, { packageVersion: version });
}

void start().catch(error => {
  process.stderr.write(`CoSpace MCP: ${error.message}\n`);
  process.exitCode = 1;
});
