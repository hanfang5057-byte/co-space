import { strict as assert } from 'node:assert';
import { moduleDependencies } from './architecture-dependencies.mts';

export function assertKernelPurity(file: string, source: string): void {
  for (const { specifier } of moduleDependencies(file, source))
    assert.ok(
      specifier.startsWith('.') || specifier.startsWith('@cospace/'),
      `${file} must stay host- and dependency-neutral: ${specifier}`,
    );
  assert.doesNotMatch(
    source,
    /\b(?:window|localStorage|sessionStorage|chrome)\s*\./,
    `${file} must not read host globals`,
  );
}
