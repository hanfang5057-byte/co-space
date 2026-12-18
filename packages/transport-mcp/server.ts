/** Host-independent MCP facade over the shared CoSpace tool specifications. */
import { McpServer } from '@modelcontextprotocol/server';
import { TOOL_GUIDANCE } from '../agent-contract/src/index.ts';
import { createToolSpecs, publicError } from './handlers.ts';
import type { ReviewToolService } from './service.ts';
import { normalizeMcpSessionAuthor } from './tool-contract.ts';

interface ServerOptions {
  reviewUrl?: string | (() => string);
  documentLinkFor?: (docId: string) => string;
  serverVersion?: string;
  versionNotice?: string;
  toolCallGuard?: (name: string, args: unknown) => unknown | Promise<unknown>;
  onRequestStart?: () => void;
  onRequestEnd?: () => void;
  skillCatalog?: { attach(server: McpServer): void };
  /** Whether this host supplies the MCP client's normalized name as session author. */
  sessionIdentity?: boolean;
}
const text = (result: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(result) }],
  ...(result && typeof result === 'object' && !Array.isArray(result)
    ? { structuredContent: result as Record<string, unknown> }
    : {}),
});

export function createMcpServer(
  service: ReviewToolService,
  {
    reviewUrl,
    documentLinkFor,
    serverVersion = '0.3.0',
    versionNotice,
    toolCallGuard,
    onRequestStart,
    onRequestEnd,
    skillCatalog,
    sessionIdentity = false,
  }: ServerOptions = {},
): McpServer {
  const instructions = [
    TOOL_GUIDANCE,
    skillCatalog
      ? 'This server also provides the cospace-review Skill through the MCP Skills extension.'
      : '',
    versionNotice || '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const server = new McpServer({ name: 'CoSpace', version: serverVersion }, { instructions });
  for (const [name, spec] of createToolSpecs(service, {
    reviewUrl,
    documentLinkFor,
  })) {
    const registration: {
      description: string;
      inputSchema: typeof spec.inputSchema;
      annotations?: typeof spec.annotations;
    } = { description: spec.description, inputSchema: spec.inputSchema };
    if (spec.annotations) registration.annotations = spec.annotations;
    server.registerTool(name, registration, async (args) => {
      onRequestStart?.();
      try {
        const gateError = await toolCallGuard?.(name, args);
        if (gateError) throw gateError;
        const defaultAuthor = sessionIdentity
          ? normalizeMcpSessionAuthor(server.server.getClientVersion()?.name)
          : undefined;
        return text(
          await spec.execute(args, defaultAuthor === undefined ? undefined : { defaultAuthor }),
        );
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
