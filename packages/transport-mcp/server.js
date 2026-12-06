/** Host-independent MCP facade over the shared CoSpace tool specifications. */
import { McpServer } from '@modelcontextprotocol/server';
import { createToolSpecs, publicError, TOOL_GUIDANCE } from './handlers.js';

const text = result => ({ content: [{ type: 'text', text: JSON.stringify(result) }], ...(result && typeof result === 'object' && !Array.isArray(result) ? { structuredContent: result } : {}) });

export function createMcpServer(service, collaboration = null, { reviewUrl, documentLinkFor, serverVersion = '0.3.0', versionNotice, toolCallGuard, onRequestStart, onRequestEnd, skillCatalog } = {}) {
  const initialReviewUrl = typeof reviewUrl === 'function' ? reviewUrl() : reviewUrl;
  const instructions = [
    `CoSpace document operations are exposed as tools, not document resources. ${TOOL_GUIDANCE}`,
    skillCatalog ? 'This server also provides the cospace-review Skill through the MCP Skills extension.' : '',
    initialReviewUrl ? `The local review UI is available at ${initialReviewUrl}. When a tool returns a reviewUrl, include it as a Markdown link. The user reviews and decides every suggestion there.` : '',
    documentLinkFor ? 'When a tool returns documentLink, include it as a Markdown link. It opens that document in the host document sidebar.' : '',
    versionNotice || '',
  ].filter(Boolean).join('\n\n');
  const server = new McpServer({ name: 'CoSpace', version: serverVersion }, { instructions });
  for (const [name, spec] of createToolSpecs(service, collaboration, { reviewUrl, documentLinkFor })) {
    const registration = { description: spec.description, inputSchema: spec.inputSchema };
    if (spec.annotations) registration.annotations = spec.annotations;
    server.registerTool(name, registration, async args => {
      onRequestStart?.();
      try {
        const gateError = await toolCallGuard?.(name, args);
        if (gateError) throw gateError;
        return text(await spec.execute(args));
      } catch (error) {
        return { isError: true, ...text({ error: publicError(error) }) };
      } finally {
        onRequestEnd?.();
      }
    });
  }
  skillCatalog?.attach(server);
  return server;
}
