import assert from 'node:assert/strict';
import test from 'node:test';
import type { TypeScriptSource } from '../../scripts/lib/typescript-source-program.mts';

interface Probe extends TypeScriptSource {
  reason: RegExp;
}

/**
 * Compile independent negative modules together. Each named test must find
 * its own diagnostics, even when another module triggers the same rule.
 * Mutations of existing files and positive controls run separately.
 */
export function testArchitectureProbes(
  workspace: () => Promise<TypeScriptSource[]>,
  check: (files: TypeScriptSource[]) => void,
  groups: Record<string, Probe[]>,
): void {
  async function collect(): Promise<string[]> {
    const sources = await workspace();
    const probes = Object.values(groups).flat();
    const files = [...sources, ...probes];
    assert.equal(
      new Set(files.map(({ file }) => file)).size,
      files.length,
      'duplicate architecture probe',
    );
    try {
      check(files);
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      const messages: unknown = error.actual;
      if (
        !Array.isArray(messages) ||
        !messages.every((item): item is string => typeof item === 'string')
      )
        throw error;
      for (const message of messages)
        assert.ok(
          probes.some(({ file }) => message.startsWith(file + ':')),
          message,
        );
      return messages;
    }
    assert.fail('Expected the architecture checker to reject the probes');
  }

  let diagnostics: Promise<string[]> | undefined;
  for (const [name, probes] of Object.entries(groups)) {
    test(name, async () => {
      const messages = await (diagnostics ??= collect());
      for (const { file, reason } of probes) {
        const own = messages.filter((message) => message.startsWith(file + ':')).join('\n');
        assert.match(own, reason, file + '\n' + own);
      }
    });
  }
}
