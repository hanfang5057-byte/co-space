import { readFile, writeFile } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../packages/transport-mcp/server.js';
import { TOOL_GUIDANCE } from '../packages/transport-mcp/handlers.js';
const output = new URL('../crates/transport-mcp/contracts/tools.json', import.meta.url);
const server = createMcpServer({});
const client = new Client({ name: 'contract-generator', version: '1.0.0' });
const [a,b] = InMemoryTransport.createLinkedPair();
await Promise.all([server.connect(a),client.connect(b)]);
try {
  const {tools} = await client.listTools();
  const content = `${JSON.stringify({ guidance: TOOL_GUIDANCE, tools }, null, 2)}\n`;
  if (process.argv.includes('--check')) {
    if (await readFile(output,'utf8').catch(()=>null) !== content) throw new Error('Rust MCP contract is stale; run node scripts/build-rust-mcp-contract.mjs');
  } else await writeFile(output, content);
} finally {await client.close();await server.close();}
