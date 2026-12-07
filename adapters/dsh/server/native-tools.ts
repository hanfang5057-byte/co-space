/**
 * Adapt the host-neutral CoSpace tool specifications to DSH's native tool
 * registry. A tool keeps one contract: the model-facing schema comes from the
 * same zod source the MCP facade uses, success values render as one JSON text
 * block (the same payload the client tool cards parse), and a failure throws
 * the public error text.
 * @module
 */
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import {
  safeErrorCode,
  safeFaultDomain,
  safeOperation,
  validRequestId,
} from '../../../packages/diagnostics/src/index.ts';
import { publicErrorMessage } from '../../../packages/transport-mcp/handlers.ts';

type DiagnosticLogger = (event: string, fields?: Record<string, unknown>) => void;
interface ToolSpec {
  description: string;
  inputSchema: Record<string, z.ZodType>;
  execute: (
    args: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ) => unknown | Promise<unknown>;
}

/**
 * Convert one shared tool spec into a DSH ToolDefinition.
 * @param {string} name - model-facing tool name, e.g. `space_document_read`.
 * @param {object} spec - entry from `createToolSpecs`.
 * @returns {object} ToolDefinition for `ctx.tools.register`.
 */
export function toToolDefinition(
  name: string,
  spec: ToolSpec,
  diagnostics: DiagnosticLogger = () => {},
): {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: {
    schema: { type: string };
    render: (_args: unknown, value: unknown) => { type: string; text: string }[];
  };
  execute: (args: Record<string, unknown>, exec?: { signal?: AbortSignal }) => Promise<unknown>;
} {
  const emit: DiagnosticLogger = (event, fields) => {
    try {
      diagnostics(event, fields);
    } catch {}
  };
  return {
    name,
    description: spec.description,
    // zod's JSON Schema projection carries a non-enumerable `~standard` vendor
    // marker that the host's lossless-JSON projection rejects; round-trip to a
    // plain record and drop the `$schema` preamble the model does not need.
    parameters: plainJsonSchema(z.toJSONSchema(z.object(spec.inputSchema))),
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec = {}) {
      const requestId = randomUUID();
      const started = performance.now();
      const operation = safeOperation(name);
      const operationId = validRequestId(args?.operationId) ? args.operationId : undefined;
      try {
        // The host contract asks every tool to observe or forward its cancellation
        // signal; the shared spec ignores the option when it has nothing to cancel.
        exec?.signal?.throwIfAborted?.();
        const result = await spec.execute(args ?? {}, { signal: exec?.signal });
        emit('request.complete', {
          requestId,
          operationId,
          operation,
          outcome: 'success',
          durationMs: Math.round(performance.now() - started),
        });
        return result;
      } catch (error) {
        emit('request.failure', {
          level: 'warn',
          requestId,
          operationId,
          operation,
          outcome: 'failure',
          errorCode: safeErrorCode(error),
          faultDomain: safeFaultDomain(error),
          durationMs: Math.round(performance.now() - started),
        });
        throw new Error(publicErrorMessage(error));
      }
    },
  };
}

/** Plain, losslessly JSON-serializable copy of one generated schema. */
function plainJsonSchema(schema: unknown): Record<string, unknown> {
  const parameters = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
  delete parameters.$schema;
  return parameters;
}
